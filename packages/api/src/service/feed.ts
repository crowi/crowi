import {
  ALL_SCOPES,
  type CreateFeedRequest,
  FEED_LIMITS,
  FEED_READ_LIMITS,
  type FeedAudienceRequest,
  type FeedCondition,
  type FeedDefinition,
  FeedDefinitionSchema,
  type FeedDegraded,
  type FeedItemsRequest,
  type FeedItemsResponse,
  type FeedKeywordUnavailableCode,
  type FeedLatestPage,
  type FeedListResponse,
  type FeedPreviewRequest,
  type FeedPreviewResponse,
  type FeedReadAllChange,
  type FeedReadAllRequest,
  type FeedReadAllResponse,
  type FeedReadRequest,
  type FeedReadResponse,
  type FeedReadUndoRequest,
  type FeedReadUndoResponse,
  type FeedResponse,
  type FeedResponseDefinition,
  type FeedRoleRef,
  type FeedSummary,
  type FeedUnreadCountsResponse,
  type FeedUserRef,
  feedValidationDetails,
  type ListFeedsRequest,
  pageDisplayName,
  type UpdateFeedRequest,
} from '@crowi/api-contract';
import type { SearchDriver } from '@crowi/plugin-api';
import Debug from 'debug';
import type { FeedNotificationRecord, FeedNotificationRepository } from 'src/repository/feed-notification-repository';
import type { FeedRecord, FeedRepository, FeedSharedWith, FeedSummaryRecord, FeedUpdateInput, FeedViewer } from 'src/repository/feed-repository';
import type { PageReadRepository, PageReadRow } from 'src/repository/page-read-repository';
import { type FeedCountResult, FeedPageQueryTimeoutError, type PageListRowSource, type PageRepository } from 'src/repository/page-repository';
import { RevisionQueryTimeoutError, type RevisionRepository } from 'src/repository/revision-repository';
import type { UserProfileRow, UserRepository } from 'src/repository/user-repository';
import type { FeedChangeSignal } from 'src/service/feed-change-signal';
import { decodeFeedCursor, encodeFeedCursor, FeedCursorDecodeError, type FeedPosition, positionOfPageRow } from 'src/service/feed-cursor';
import { compileFeedQueryPlan, FeedPlanValidationError, type FeedQueryPlan, type StoredFeedDefinition } from 'src/service/feed-query-plan';
import type { FeedRoleActor, FeedRoleCatalog, FeedRoleReader } from 'src/service/feed-role-reader';
import {
  evaluateKeywordFeed,
  type FeedKeywordAvailability,
  FeedKeywordUnavailableError,
  type FeedSearchViewerResolver,
  feedKeywordUnavailableMessage,
  getFeedKeywordAvailability,
  type KeywordFeedEvaluationResult,
} from 'src/service/feed-search';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import { issuePageListScope, type PageListAccessAuthorizer, type PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { type PageListRelationDependencies, readPageRelationCounts } from 'src/service/page-list-relations';
import { ensureReadBaseline, isListedPageUnread, isPageUnread, readStateForPages } from 'src/service/page-read';
import { isViewableUserStatus } from 'src/service/user-profile-status';
import { isValidObjectId } from 'src/util/object-id';
import { buildRevisionExcerpt } from 'src/util/page-excerpt';
import { toPageListRowResponse } from 'src/util/page-list-response';
import { isDeletedUserStatus } from 'src/util/response-fields';
import { z } from 'zod';

const debug = Debug('crowi:service:feed');

export const FEED_READ_COUNT_CAP = FEED_READ_LIMITS.maxCount;
export const FEED_READ_SCAN_LIMIT = FEED_READ_LIMITS.scanLimit;
export const FEED_READ_SCAN_BATCH = 100;
export const FEED_READ_SCAN_DEADLINE_MS = 3000;
export const FEED_READ_COUNTS_BUDGET_MS = 3000;
export const FEED_READ_COUNTS_MAX_FEEDS = FEED_READ_LIMITS.maxCountsFeeds;

export type { FeedViewer };

type FeedViewTarget = Readonly<{ visibility: string; ownerId: string; sharedWith?: FeedSharedWith }>;

/**
 * Who may see a feed, in order: its owner, everyone for a workspace feed, the users a restricted feed names, then the
 * members of the Roles it names. `'read-roles'`: only the last can still decide.
 */
export const decideFeedView = (feed: FeedViewTarget, userId: string): 'allow' | 'deny' | 'read-roles' => {
  if (feed.ownerId === userId || feed.visibility === 'workspace') return 'allow';
  if (feed.visibility !== 'restricted') return 'deny';
  if (feed.sharedWith?.userIds.includes(userId)) return 'allow';
  return feed.sharedWith?.roleIds.length ? 'read-roles' : 'deny';
};

const sharesRole = (feed: FeedViewTarget, roleIds: readonly string[]): boolean => feed.sharedWith?.roleIds.some((id) => roleIds.includes(id)) ?? false;

export const canViewFeed = (feed: FeedViewTarget, viewer: FeedViewer): boolean => {
  const decision = decideFeedView(feed, viewer.userId);
  return decision === 'allow' || (decision === 'read-roles' && sharesRole(feed, viewer.roleIds));
};

/** `canViewFeed`, reading the viewer's Roles only when they decide it. */
export const canViewFeedWithRoles = async (feed: FeedViewTarget, userId: string, readRoleIds: () => Promise<readonly string[]>): Promise<boolean> => {
  const decision = decideFeedView(feed, userId);
  return decision === 'read-roles' ? sharesRole(feed, await readRoleIds()) : decision === 'allow';
};

export type FeedValidationDetails = Readonly<{ fieldErrors: Record<string, string[]>; formErrors: string[] }>;
export type CreateFeedServiceInput = FeedRoleActor & Readonly<{ request: CreateFeedRequest }>;
export type GetFeedServiceInput = FeedRoleActor & Readonly<{ feedId: string }>;
export type ListFeedsServiceInput = Readonly<{ actorId: string; query: ListFeedsRequest }>;
export type UpdateFeedServiceInput = FeedRoleActor & Readonly<{ feedId: string; request: UpdateFeedRequest }>;
export type DeleteFeedServiceInput = Readonly<{ actorId: string; feedId: string }>;
export type PreviewFeedServiceInput = FeedRoleActor & Readonly<{ credential: CallerAccessCredential; request: FeedPreviewRequest; now: Date }>;
export type ListFeedItemsServiceInput = FeedRoleActor &
  Readonly<{
    credential: CallerAccessCredential;
    feedId: string;
    query: FeedItemsRequest;
    now: Date;
  }>;
export type CountUnreadServiceInput = FeedRoleActor & Readonly<{ now: Date }>;
export type MarkFeedReadServiceInput = Readonly<{ actorId: string; feedId: string; request: FeedReadRequest; now: Date }>;
export type MarkFeedAllReadServiceInput = FeedRoleActor & Readonly<{ feedId: string; request: FeedReadAllRequest; now: Date }>;
export type UndoFeedAllReadServiceInput = Readonly<{ actorId: string; feedId: string; request: FeedReadUndoRequest; now: Date }>;
/** `keywordUnavailableCode` is set when the refusal is about the definition's `text` condition. */
export type FeedDefinitionRefusal =
  | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails; keywordUnavailableCode?: FeedKeywordUnavailableCode }>
  | Readonly<{ kind: 'unavailable'; keywordUnavailableCode?: FeedKeywordUnavailableCode }>;
export type FeedCreateResult = Readonly<{ kind: 'ok'; response: FeedResponse }> | FeedDefinitionRefusal;
export type FeedGetResult = Readonly<{ kind: 'ok'; response: FeedResponse }> | Readonly<{ kind: 'not-found' }>;
export type FeedListResult = Readonly<{ kind: 'ok'; response: FeedListResponse }> | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>;
export type FeedUpdateResult =
  | Readonly<{ kind: 'ok'; response: FeedResponse }>
  | FeedDefinitionRefusal
  | Readonly<{ kind: 'not-found' }>
  | Readonly<{ kind: 'forbidden' }>
  /** The feed has another version than the request named; `response` is what is stored. */
  | Readonly<{ kind: 'conflict'; response: FeedResponse }>;
export type FeedDeleteResult = Readonly<{ kind: 'ok' }> | Readonly<{ kind: 'not-found' }> | Readonly<{ kind: 'forbidden' }>;
export type FeedAdminDeleteResult = Readonly<{ kind: 'ok' }> | Readonly<{ kind: 'not-found' }>;
export type FeedPreviewResult = Readonly<{ kind: 'ok'; response: FeedPreviewResponse }> | FeedDefinitionRefusal;
export type FeedItemsResult = Readonly<{ kind: 'ok'; response: FeedItemsResponse }> | Readonly<{ kind: 'not-found' }> | FeedDefinitionRefusal;
export type FeedReadResult = Readonly<{ kind: 'ok'; response: FeedReadResponse }> | Readonly<{ kind: 'not-found' }>;
export type FeedReadAllResult = Readonly<{ kind: 'ok'; response: FeedReadAllResponse }> | Readonly<{ kind: 'not-found' }> | FeedDefinitionRefusal;
export type FeedReadUndoResult = Readonly<{ kind: 'ok'; response: FeedReadUndoResponse }> | Readonly<{ kind: 'not-found' }>;

export const FEED_WORKSPACE_NOTICE =
  'This feed is shared with the workspace. Its name, description, path values, usernames and keyword are visible to every active user, whatever pages they can read. Role names are visible only to readers who can select those roles. Other role entries are hidden and their conditions may be only partially evaluated. Each reader sees only pages they can read. Readers may infer role membership from the authors of matching pages they can read. Do not share a feed if this disclosure is inappropriate.';

export const FEED_RESTRICTED_NOTICE =
  'This feed is shared with the people and roles named in its audience. Its name, description, path values, usernames and keyword are visible to everyone who can open it, whatever pages they can read. Role names are visible only to readers who can select those roles. Other role entries are hidden and their conditions may be only partially evaluated. Each reader sees only pages they can read. Readers may infer role membership from the authors of matching pages they can read. Do not share a feed if this disclosure is inappropriate.';

export const FEED_VISIBILITY_DISCLOSURE = `${FEED_WORKSPACE_NOTICE} ${FEED_RESTRICTED_NOTICE}`;

export const FEED_ROLES_UNAVAILABLE_REASON = 'Role conditions require page access policies.';
const ROLE_NOT_AVAILABLE_MESSAGE = 'Role is not available to the caller.';
const AUDIENCE_NEEDS_RESTRICTED = 'audience: only for a restricted feed';
const AUDIENCE_NEEDS_ENTRY = 'audience: needs at least one user or role';

export type FeedServiceDependencies = Readonly<{
  feeds: FeedRepository;
  /** The same repository instance `access` was built from: caller access finds each row's evidence in it. */
  pages: Pick<
    PageRepository,
    'findFeedPage' | 'findFeedCandidates' | 'findReadableFeedPositions' | 'findFeedPageRevisions' | 'readReadablePageRevisions' | 'countFeedPages'
  >;
  reads: PageReadRepository;
  revisions: Pick<RevisionRepository, 'findRenderSources'>;
  users: Pick<UserRepository, 'findByUsernames' | 'findByIds'>;
  authorizer: PageListReadAuthorizer;
  access: Pick<PageListAccessAuthorizer, 'projectCallerAccess'>;
  relations: PageListRelationDependencies;
  roleReader: FeedRoleReader;
  /** The active search driver, read once per request, and the bridge from a list scope to what it filters with. */
  search: Readonly<{ getDriver: () => SearchDriver | null | undefined; resolveViewer: FeedSearchViewerResolver }>;
  /** Called once an update or deletion of a feed has been written. */
  signal: FeedChangeSignal;
  /** Read for the Slack line of a feed; this service writes none of it. */
  feedNotifications: Pick<FeedNotificationRepository, 'findByFeed' | 'findByFeeds'>;
}>;
export type EvaluateFeedForDeliveryInput = Readonly<{
  feed: FeedRecord;
  /** Whose read access bounds the candidates. */
  actorId: string;
  since?: FeedPosition;
  /** Candidates to collect after `accept`. */
  limit: number;
  /** Rows read before `accept`, at most. */
  maxScanRows: number;
  now: Date;
  excludeLastUpdateUser?: string;
  accept?: (pageId: string) => Promise<boolean>;
}>;
export type FeedDeliveryEvaluation =
  | Readonly<{
      kind: 'ok';
      candidates: readonly PageListRowSource[];
      totalItems: number;
      /** A limit stopped the scan with rows left over, so `totalItems` is a lower bound. */
      truncated: boolean;
      /** The position of the newest row read, accepted or not. */
      newest?: FeedPosition;
      hasRaw: boolean;
    }>
  | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>
  | Readonly<{ kind: 'unavailable' }>
  | Readonly<{ kind: 'degraded'; clauses: string[]; reason: FeedKeywordUnavailableCode }>;
export type FeedServices = Readonly<{
  /** Read-only: it neither reads nor creates read state. */
  evaluateFeedForDelivery: (input: EvaluateFeedForDeliveryInput) => Promise<FeedDeliveryEvaluation>;
  createFeed: (input: CreateFeedServiceInput) => Promise<FeedCreateResult>;
  getFeed: (input: GetFeedServiceInput) => Promise<FeedGetResult>;
  listFeeds: (input: ListFeedsServiceInput) => Promise<FeedListResult>;
  updateFeed: (input: UpdateFeedServiceInput) => Promise<FeedUpdateResult>;
  deleteFeed: (input: DeleteFeedServiceInput) => Promise<FeedDeleteResult>;
  /** An administrator deletes a workspace feed, or a restricted feed shared with them. */
  deleteFeedAsAdmin: (input: { actorId: string; feedId: string }) => Promise<FeedAdminDeleteResult>;
  previewFeed: (input: PreviewFeedServiceInput) => Promise<FeedPreviewResult>;
  listFeedItems: (input: ListFeedItemsServiceInput) => Promise<FeedItemsResult>;
  countUnreadForVisibleFeeds: (input: CountUnreadServiceInput) => Promise<FeedUnreadCountsResponse>;
  markFeedRead: (input: MarkFeedReadServiceInput) => Promise<FeedReadResult>;
  markFeedAllRead: (input: MarkFeedAllReadServiceInput) => Promise<FeedReadAllResult>;
  undoFeedAllRead: (input: UndoFeedAllReadServiceInput) => Promise<FeedReadUndoResult>;
  readRoleCatalog: (actor: FeedRoleActor) => Promise<FeedRoleCatalog>;
  getKeywordAvailability: () => Promise<FeedKeywordAvailability>;
}>;

// The wrapper gives a service-level failure the same `definition.<dot path>` messages the HTTP body validation gives.
const DefinitionBodySchema = z.object({ definition: FeedDefinitionSchema });

type Checked<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; details: FeedValidationDetails }>;

const fieldError = (field: string, messages: string[]): FeedValidationDetails => ({ fieldErrors: { [field]: messages }, formErrors: [] });

const parseDefinition = (definition: unknown): Checked<FeedDefinition> => {
  const parsed = DefinitionBodySchema.safeParse({ definition });
  return parsed.success
    ? { ok: true, value: parsed.data.definition }
    : { ok: false, details: feedValidationDetails(parsed.error) as unknown as FeedValidationDetails };
};

const clausesOf = (definition: StoredFeedDefinition): { condition: FeedCondition; path: string }[] => [
  ...definition.match.map((condition, i) => ({ condition, path: `match.${i}` })),
  ...(definition.exclude ?? []).map((condition, i) => ({ condition, path: `exclude.${i}` })),
];

const usersOf = (condition: FeedCondition): readonly string[] =>
  condition.field === 'author' || condition.field === 'lastUpdater' ? (condition.users ?? []) : [];

const rolesOf = (condition: FeedCondition): readonly string[] => (condition.field === 'author' ? (condition.roles ?? []) : []);

const hasRoles = (definition: StoredFeedDefinition): boolean => clausesOf(definition).some(({ condition }) => rolesOf(condition).length > 0);

/** Replaces each username and role name with the id it names, dropping the request-only `expectedRoleIds`. */
const mapReferences = (definition: FeedDefinition, userId: (username: string) => string, roleId: (name: string) => string): StoredFeedDefinition => {
  const map = (condition: FeedCondition) => {
    if (condition.field === 'lastUpdater') return condition.users === undefined ? condition : { ...condition, users: condition.users.map(userId) };
    if (condition.field !== 'author') return condition;
    const { expectedRoleIds: _expected, users, roles, ...rest } = condition;
    return { ...rest, ...(users ? { users: users.map(userId) } : {}), ...(roles ? { roles: roles.map(roleId) } : {}) };
  };
  return { ...definition, match: definition.match.map(map), ...(definition.exclude ? { exclude: definition.exclude.map(map) } : {}) };
};

/** The role ids of `definition` that `catalog` lets this reader use, and the clauses naming one it does not. */
const resolveRoleSelectors = (definition: StoredFeedDefinition, catalog: FeedRoleCatalog): { roleIds: string[]; degraded: string[] } => {
  const visible = new Set(catalog.roles.map((role) => role.id));
  const roleIds = new Set<string>();
  const degraded: string[] = [];
  for (const { condition, path } of clausesOf(definition)) {
    let hidden = false;
    for (const id of rolesOf(condition)) {
      if (visible.has(id)) roleIds.add(id);
      else hidden = true;
    }
    if (hidden) degraded.push(`${path}.roles`);
  }
  return { roleIds: [...roleIds], degraded };
};

const rolesUnavailable = (definition: StoredFeedDefinition): FeedValidationDetails =>
  fieldError(
    'definition',
    clausesOf(definition).flatMap(({ condition, path }) =>
      rolesOf(condition).length > 0 ? [`definition.${path}.roles: ${FEED_ROLES_UNAVAILABLE_REASON}`] : [],
    ),
  );

/** A page an unread scan selected, as it observed it. */
type UnreadPage = Readonly<{ pageId: string; revisionId: string; row: PageReadRow | undefined }>;
/**
 * `stoppedBy` is absent when the scan reached the end of the feed. `'window'`: the whole window of candidates was
 * examined, so the unread count within it is exact. `'cut'`: the count cap, the deadline or a query timeout ended the
 * scan first. `next` is where to continue, when it looked at anything.
 */
type UnreadScan = Readonly<{
  unread: readonly UnreadPage[];
  stoppedBy?: 'window' | 'cut';
  next?: FeedPosition;
  /** The newest page of the feed: null when the feed has none, absent when the scan could not tell. */
  first?: FeedScanFirstPage | null;
}>;

type FeedScanFirstPage = Readonly<{ pageId: string; path: string; updatedAt: Date; updaterId: string | null }>;

type ScanCandidate = Readonly<{ id: string; revisionId: string | null; updatedAt: unknown; position: FeedPosition; path: string; updaterId: string | null }>;

const TIMED_OUT = Symbol('timed out');

/** `work` or `TIMED_OUT` after `ms`; a later failure of an abandoned `work` is handled by the race. */
const raceDeadline = <T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> => {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(ms, 0));
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
};

type KeywordSearch = Readonly<{ driver: SearchDriver; availability: Extract<FeedKeywordAvailability, { available: true }> }>;

const textIndexOf = (definition: StoredFeedDefinition): number => definition.match.findIndex((condition) => condition.field === 'text');

/** How a write or a preview answers a `text` condition the search side cannot serve. */
const refuseKeyword = (matchIndex: number, reason: FeedKeywordUnavailableCode): FeedDefinitionRefusal =>
  reason === 'unreachable'
    ? { kind: 'unavailable', keywordUnavailableCode: reason }
    : {
        kind: 'validation-error',
        details: fieldError('definition', [`definition.match.${matchIndex}.field: ${feedKeywordUnavailableMessage(reason)}`]),
        keywordUnavailableCode: reason,
      };

const toUserRef = (id: string, row: UserProfileRow | undefined): FeedUserRef =>
  row === undefined || isDeletedUserStatus(row.status)
    ? { id, username: '', name: '', deleted: true }
    : { id, username: row.username ?? '', name: row.name ?? '' };

const toResponseDefinition = (
  definition: StoredFeedDefinition,
  userRef: (id: string) => FeedUserRef,
  roleRef: (id: string) => FeedRoleRef,
): FeedResponseDefinition => {
  const map = (condition: FeedCondition) => {
    if (condition.field !== 'author' && condition.field !== 'lastUpdater') return condition;
    return {
      ...condition,
      ...(condition.users !== undefined ? { users: condition.users.map(userRef) } : {}),
      ...(condition.field === 'author' && condition.roles !== undefined ? { roles: condition.roles.map(roleRef) } : {}),
    };
  };
  return {
    ...definition,
    match: definition.match.map(map),
    ...(definition.exclude ? { exclude: definition.exclude.map(map) } : {}),
  } as FeedResponseDefinition;
};

/** The name of a private channel is shown to the feed owner only. */
const toSlackSummary = (notification: FeedNotificationRecord, isOwner: boolean): NonNullable<FeedSummary['slack']> => {
  const { channel, timing, timeOfDay } = notification;
  if (!channel?.isPrivate) return { channelName: channel?.name ?? null, timing, timeOfDay };
  return { channelName: isOwner ? channel.name : null, channelPrivate: true, timing, timeOfDay };
};

const toSummary = (record: FeedSummaryRecord, owner: FeedUserRef, notification: FeedNotificationRecord | null, viewerId: string): FeedSummary => ({
  id: record.id,
  owner,
  name: record.name,
  description: record.description,
  visibility: record.visibility,
  createdAt: record.createdAt.toISOString(),
  updatedAt: record.updatedAt.toISOString(),
  slack: notification?.enabled ? toSlackSummary(notification, record.ownerId === viewerId) : null,
});

/** The excerpts of the rows' revisions by revision id. An excerpt is optional: a slow read drops all of them. */
export const readRevisionExcerpts = async (
  revisions: Pick<RevisionRepository, 'findRenderSources'>,
  rows: readonly PageListRowSource[],
): Promise<ReadonlyMap<string, string>> => {
  const excerpts = new Map<string, string>();
  const ids = [...new Set(rows.flatMap((row) => (row.revision?.id ? [row.revision.id] : [])))];
  if (ids.length === 0) return excerpts;
  let sources: Awaited<ReturnType<RevisionRepository['findRenderSources']>>;
  try {
    sources = await revisions.findRenderSources(ids);
  } catch (err) {
    if (!(err instanceof RevisionQueryTimeoutError)) throw err;
    debug('feed excerpts skipped: timeout %d', rows.length);
    return excerpts;
  }
  for (const source of sources) {
    try {
      const excerpt = buildRevisionExcerpt(source);
      if (excerpt) excerpts.set(source.id, excerpt);
    } catch {
      // One broken revision must not fail the whole read.
      debug('feed excerpt failed: revision %s', source.id);
    }
  }
  return excerpts;
};

export const createFeedServices = (deps: FeedServiceDependencies): FeedServices => {
  const userRefs = async (ids: readonly string[]): Promise<(id: string) => FeedUserRef> => {
    const rows = await deps.users.findByIds([...new Set(ids)]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return (id) => toUserRef(id, byId.get(id));
  };

  /** One request reads the catalog once, however many places need it. */
  const catalogOf = (actor: FeedRoleActor): (() => Promise<FeedRoleCatalog>) => {
    let read: Promise<FeedRoleCatalog> | undefined;
    return () => (read ??= deps.roleReader.readCatalog(actor));
  };

  const toResponse = async (record: FeedRecord, withNotice: boolean, catalog: () => Promise<FeedRoleCatalog>, viewerId: string): Promise<FeedResponse> => {
    // Only the owner of a restricted feed is told who it is shared with.
    const audience = record.visibility === 'restricted' && record.ownerId === viewerId ? record.sharedWith : undefined;
    const [userRef, notification] = await Promise.all([
      userRefs([record.ownerId, ...(audience?.userIds ?? []), ...clausesOf(record.definition).flatMap(({ condition }) => usersOf(condition))]),
      deps.feedNotifications.findByFeed(record.id),
    ]);
    let roleRef = (_id: string): FeedRoleRef => ({ hidden: true });
    let degraded: FeedDegraded | undefined;
    if (hasRoles(record.definition) || (audience?.roleIds.length ?? 0) > 0) {
      const visible = await catalog();
      const names = new Map(visible.roles.map((role) => [role.id, role.name]));
      roleRef = (id) => {
        const name = names.get(id);
        return name === undefined ? { hidden: true } : { id, name };
      };
      const { degraded: clauses } = resolveRoleSelectors(record.definition, visible);
      if (clauses.length > 0) degraded = { clauses, ...(visible.available ? {} : { roleConditionsUnavailable: true }) };
    }
    const notice = record.visibility === 'workspace' ? FEED_WORKSPACE_NOTICE : record.visibility === 'restricted' ? FEED_RESTRICTED_NOTICE : undefined;
    return {
      feed: {
        ...toSummary(record, userRef(record.ownerId), notification, viewerId),
        version: record.version,
        definition: toResponseDefinition(record.definition, userRef, roleRef),
        ...(degraded ? { degraded } : {}),
        ...(audience ? { audience: { users: audience.userIds.map(userRef), roles: audience.roleIds.map(roleRef) } } : {}),
      },
      ...(withNotice && notice ? { notice } : {}),
    };
  };

  /** The ids of those `usernames` that name a user who can be chosen. */
  const userIdsByName = async (usernames: readonly string[]): Promise<Map<string, string>> => {
    const unique = [...new Set(usernames)];
    const rows = unique.length === 0 ? [] : await deps.users.findByUsernames(unique);
    return new Map(rows.filter((row) => isViewableUserStatus(row.status)).map((row) => [row.username as string, row.id]));
  };

  /**
   * Replaces the usernames and role names of an audience with their ids, resolved as a definition's authors are. The
   * owner always sees their feed, so naming them is dropped rather than refused.
   */
  const resolveAudience = async (
    audience: FeedAudienceRequest | undefined,
    ownerId: string,
    catalog: () => Promise<FeedRoleCatalog>,
  ): Promise<Checked<FeedSharedWith>> => {
    const { users = [], roles = [], expectedRoleIds } = audience ?? {};
    let roleIds = new Map<string, string>();
    if (roles.length > 0) {
      const visible = await catalog();
      if (!visible.available) {
        return {
          ok: false,
          details: fieldError(
            'audience',
            roles.map((_, j) => `audience.roles.${j}: ${FEED_ROLES_UNAVAILABLE_REASON}`),
          ),
        };
      }
      roleIds = new Map(visible.roles.map((role) => [role.name, role.id]));
    }
    const userIds = await userIdsByName(users);
    const refused = [
      ...users.flatMap((username, i) => (userIds.has(username) ? [] : [`audience.users.${i}: no user named ${JSON.stringify(username)}`])),
      ...roles.flatMap((name, j) => {
        const id = roleIds.get(name);
        return id !== undefined && (expectedRoleIds === undefined || expectedRoleIds[j] === id) ? [] : [`audience.roles.${j}: ${ROLE_NOT_AVAILABLE_MESSAGE}`];
      }),
    ];
    if (refused.length > 0) return { ok: false, details: fieldError('audience', refused) };
    const value = {
      userIds: [...new Set(users.map((username) => userIds.get(username) as string))].filter((id) => id !== ownerId),
      roleIds: [...new Set(roles.map((name) => roleIds.get(name) as string))],
    };
    if (value.userIds.length + value.roleIds.length === 0) return { ok: false, details: fieldError('audience', [AUDIENCE_NEEDS_ENTRY]) };
    return { ok: true, value };
  };

  /** Validates a definition as sent and replaces each username and role name with the id it names for this caller. */
  const resolveDefinition = async (definition: unknown, catalog: () => Promise<FeedRoleCatalog>): Promise<Checked<StoredFeedDefinition>> => {
    const parsed = parseDefinition(definition);
    if (!parsed.ok) return parsed;
    const clauses = clausesOf(parsed.value);
    let roleIds = new Map<string, string>();
    if (hasRoles(parsed.value)) {
      const visible = await catalog();
      if (!visible.available) return { ok: false, details: rolesUnavailable(parsed.value) };
      roleIds = new Map(visible.roles.map((role) => [role.name, role.id]));
    }
    const userIds = await userIdsByName(clauses.flatMap(({ condition }) => usersOf(condition)));
    const refused = clauses.flatMap(({ condition, path }) => {
      const expected = condition.field === 'author' ? condition.expectedRoleIds : undefined;
      return [
        ...usersOf(condition).flatMap((username, i) =>
          userIds.has(username) ? [] : [`definition.${path}.users.${i}: no user named ${JSON.stringify(username)}`],
        ),
        ...rolesOf(condition).flatMap((name, j) => {
          const id = roleIds.get(name);
          return id !== undefined && (expected === undefined || expected[j] === id) ? [] : [`definition.${path}.roles.${j}: ${ROLE_NOT_AVAILABLE_MESSAGE}`];
        }),
      ];
    });
    if (refused.length > 0) return { ok: false, details: fieldError('definition', refused) };
    const stored = mapReferences(
      parsed.value,
      (username) => userIds.get(username) as string,
      (name) => roleIds.get(name) as string,
    );
    // Ids are longer than short usernames; a definition that fit on the wire must also fit as stored.
    if (new TextEncoder().encode(JSON.stringify(stored)).length > FEED_LIMITS.maxDefinitionBytes) {
      return { ok: false, details: fieldError('definition', [`definition: must be at most ${FEED_LIMITS.maxDefinitionBytes} bytes when serialized`]) };
    }
    return { ok: true, value: stored };
  };

  const readKeywordSearch = async (): Promise<Readonly<{ ok: true; value: KeywordSearch }> | Readonly<{ ok: false; reason: FeedKeywordUnavailableCode }>> => {
    const driver = deps.search.getDriver();
    const availability = await getFeedKeywordAvailability(driver);
    if (!availability.available) return { ok: false, reason: availability.reason };
    return { ok: true, value: { driver: driver as SearchDriver, availability } };
  };

  /** Asks the search side only for a definition that has a `text` condition. */
  const keywordSearchFor = async (
    definition: StoredFeedDefinition,
  ): Promise<Readonly<{ ok: true; search?: KeywordSearch }> | Readonly<{ ok: false; refusal: FeedDefinitionRefusal }>> => {
    const matchIndex = textIndexOf(definition);
    if (matchIndex === -1) return { ok: true };
    const found = await readKeywordSearch();
    return found.ok ? { ok: true, search: found.value } : { ok: false, refusal: refuseKeyword(matchIndex, found.reason) };
  };

  const compile = (
    definition: StoredFeedDefinition,
    readerId: string,
    now: Date,
    roleMembers: ReadonlyMap<string, readonly string[]>,
  ): Checked<FeedQueryPlan> => {
    try {
      return { ok: true, value: compileFeedQueryPlan({ definition, readerId, now, roleMembers }) };
    } catch (err) {
      if (!(err instanceof FeedPlanValidationError)) throw err;
      return { ok: false, details: fieldError('definition', [`definition.${err.path}: ${err.message}`]) };
    }
  };

  /**
   * Expands the roles this reader may use into their members. The visible set is read again after the members, so a
   * membership or administrator right lost in between drops that role from the result.
   */
  const planFor = async (input: {
    definition: StoredFeedDefinition;
    actor: FeedRoleActor;
    catalog: () => Promise<FeedRoleCatalog>;
    now: Date;
  }): Promise<Checked<{ plan: FeedQueryPlan; degraded: string[]; expandedRoles: boolean }>> => {
    const { definition, actor, catalog, now } = input;
    let members: ReadonlyMap<string, readonly string[]> = new Map();
    let degraded: string[] = [];
    const expandedRoles = hasRoles(definition);
    if (expandedRoles) {
      const first = await catalog();
      if (!first.available) return { ok: false, details: rolesUnavailable(definition) };
      const found = await deps.roleReader.readMembers(resolveRoleSelectors(definition, first).roleIds);
      const second = await deps.roleReader.readCatalog(actor);
      if (!second.available) return { ok: false, details: rolesUnavailable(definition) };
      const still = new Set(second.roles.map((role) => role.id));
      const kept = resolveRoleSelectors(definition, { available: true, roles: first.roles.filter((role) => still.has(role.id)) });
      degraded = kept.degraded;
      members = new Map(kept.roleIds.map((id) => [id, found.get(id) ?? []]));
    }
    const plan = compile(definition, actor.actorId, now, members);
    return plan.ok ? { ok: true, value: { plan: plan.value, degraded, expandedRoles } } : plan;
  };

  const decodePositions = <K extends string>(cursors: Readonly<Record<K, string | undefined>>): Checked<Partial<Record<K, FeedPosition>>> => {
    const value: Partial<Record<K, FeedPosition>> = {};
    const fieldErrors: Record<string, string[]> = {};
    for (const [field, cursor] of Object.entries(cursors) as [K, string | undefined][]) {
      if (cursor === undefined) continue;
      try {
        value[field] = decodeFeedCursor(cursor);
      } catch (err) {
        if (!(err instanceof FeedCursorDecodeError)) throw err;
        fieldErrors[field] = [`${field}: ${err.message}`];
      }
    }
    return Object.keys(fieldErrors).length > 0 ? { ok: false, details: { fieldErrors, formErrors: [] } } : { ok: true, value };
  };

  type EvaluationInput = Readonly<{
    actorId: string;
    credential: CallerAccessCredential;
    plan: FeedQueryPlan;
    degraded: string[];
    expandedRoles: boolean;
    cursor?: FeedPosition;
    since?: FeedPosition;
    limit: number;
    now: Date;
    /** Present whenever the plan has a keyword. */
    search?: KeywordSearch;
    /** Present when the items report read state; `unreadOnly` also narrows them to the unread ones. */
    read?: Readonly<{ baselineAt: Date; unreadOnly: boolean }>;
    withExcerpt?: boolean;
  }>;

  const selectByMetadata = async (scope: PageListReadScope, input: EvaluationInput): Promise<KeywordFeedEvaluationResult> => {
    const { plan, cursor, since, limit } = input;
    const { rows, hasMore } = await deps.pages.findFeedPage({ scope, plan, limit, ...(cursor ? { cursor } : {}), ...(since ? { since } : {}) });
    const last = rows.at(-1);
    return {
      rows,
      ...(hasMore && last ? { next: positionOfPageRow(last) } : {}),
      ...(cursor === undefined && rows.length > 0 ? { newest: positionOfPageRow(rows[0]) } : {}),
    };
  };

  /** How the search driver is asked for this reader: null without a username, `'refused'` when the scope is. */
  const searchViewerOf = async (scope: PageListReadScope, actorId: string) => {
    const [reader] = await deps.users.findByIds([actorId]);
    if (!reader?.username) return null;
    return deps.search.resolveViewer(scope, reader.username) ?? ('refused' as const);
  };

  const selectByKeyword = async (
    scope: PageListReadScope,
    input: EvaluationInput,
    keyword: NonNullable<FeedQueryPlan['keyword']>,
    { driver, availability }: KeywordSearch,
  ): Promise<KeywordFeedEvaluationResult | null> => {
    const { actorId, plan, now, cursor, since, limit } = input;
    const viewer = await searchViewerOf(scope, actorId);
    if (viewer === null) return null;
    if (viewer === 'refused') return { rows: [] };
    return evaluateKeywordFeed({
      driver,
      availability,
      scope,
      ...viewer,
      plan,
      keyword,
      now,
      ...(cursor ? { cursor } : {}),
      ...(since ? { since } : {}),
      limit,
      pages: deps.pages,
    });
  };

  /**
   * The unread rows of one page of a metadata feed: batches of candidates are read until `limit` unread rows are found,
   * the window or deadline is reached, or the feed ends. `next` stands at the last candidate looked at.
   */
  const selectUnreadByMetadata = async (scope: PageListReadScope, input: EvaluationInput, baselineAt: Date): Promise<KeywordFeedEvaluationResult> => {
    const { actorId, plan, since, limit, now } = input;
    const deadline = now.getTime() + FEED_READ_SCAN_DEADLINE_MS;
    const rows: PageListRowSource[] = [];
    let position = input.cursor;
    let newest: FeedPosition | undefined;
    let examined = 0;
    for (;;) {
      const batch = Math.min(limit, FEED_READ_SCAN_LIMIT - examined);
      const found = await deps.pages.findFeedPage({ scope, plan, limit: batch, ...(position ? { cursor: position } : {}), ...(since ? { since } : {}) });
      const states = await deps.reads.findByUserAndPageIds(
        actorId,
        found.rows.map((row) => row.id),
      );
      if (input.cursor === undefined && newest === undefined && found.rows.length > 0) newest = positionOfPageRow(found.rows[0]);
      let more = found.hasMore;
      for (const [index, row] of found.rows.entries()) {
        examined++;
        position = positionOfPageRow(row);
        if (!isListedPageUnread(row, states.get(row.id), baselineAt)) continue;
        rows.push(row);
        if (rows.length === limit) {
          more = index < found.rows.length - 1 || found.hasMore;
          break;
        }
      }
      if (!more || rows.length === limit || examined >= FEED_READ_SCAN_LIMIT || Date.now() >= deadline) {
        return { rows, ...(more && position ? { next: position } : {}), ...(newest ? { newest } : {}) };
      }
    }
  };

  const toItemsResponse = async (
    scope: PageListReadScope,
    rows: readonly PageListRowSource[],
    { actorId, credential, degraded, read, withExcerpt }: EvaluationInput,
    positions: Pick<KeywordFeedEvaluationResult, 'next' | 'newest'>,
  ): Promise<FeedItemsResponse> => {
    const [readOf, relationsOf, accessMaps, excerpts] = await Promise.all([
      read ? readStateForPages(deps.reads, { userId: actorId, rows, baselineAt: read.baselineAt }) : undefined,
      readPageRelationCounts(
        deps.relations,
        rows.map((row) => row.id),
        actorId,
      ),
      rows.length === 0 ? Promise.resolve([]) : deps.access.projectCallerAccess([{ scope, rows }], credential),
      withExcerpt ? readRevisionExcerpts(deps.revisions, rows) : undefined,
    ]);
    const access = accessMaps[0];
    return {
      items: rows.map((row) => {
        const excerpt = row.revision?.id ? excerpts?.get(row.revision.id) : undefined;
        return {
          ...toPageListRowResponse({ ...row, ...relationsOf(row.id) }),
          access: access?.get(row.id) ?? null,
          ...(readOf ? { read: readOf(row) } : {}),
          ...(excerpt ? { excerpt } : {}),
        };
      }),
      ...(positions.next ? { nextCursor: encodeFeedCursor(positions.next) } : {}),
      ...(positions.newest ? { newestCursor: encodeFeedCursor(positions.newest) } : {}),
      ...(degraded.length > 0 ? { degraded: { clauses: degraded } } : {}),
    };
  };

  const evaluate = async (
    input: EvaluationInput,
  ): Promise<Readonly<{ kind: 'ok'; response: FeedItemsResponse; scope: PageListReadScope }> | FeedDefinitionRefusal> => {
    const { actorId, plan, expandedRoles, search } = input;
    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
    let found: KeywordFeedEvaluationResult | null;
    try {
      if (plan.keyword) {
        if (!search) throw new Error('a keyword plan needs a search driver');
        found = await selectByKeyword(scope, input, plan.keyword, search);
        if (found && input.read?.unreadOnly) {
          const states = await deps.reads.findByUserAndPageIds(
            actorId,
            found.rows.map((row) => row.id),
          );
          const { baselineAt } = input.read;
          found = { ...found, rows: found.rows.filter((row) => isListedPageUnread(row, states.get(row.id), baselineAt)) };
        }
      } else if (input.read?.unreadOnly) {
        found = await selectUnreadByMetadata(scope, input, input.read.baselineAt);
      } else {
        found = await selectByMetadata(scope, input);
      }
    } catch (err) {
      if (err instanceof FeedPageQueryTimeoutError) return { kind: 'unavailable' };
      if (err instanceof FeedKeywordUnavailableError) return { kind: 'unavailable', keywordUnavailableCode: 'unreachable' };
      // The driver error can quote the filter, which holds the member ids of the expanded roles.
      if (expandedRoles) throw new Error('feed page query failed');
      throw err;
    }
    // A reader without a username cannot be described to the search driver.
    if (found === null) return { kind: 'unavailable' };
    return { kind: 'ok', response: await toItemsResponse(scope, found.rows, input, found), scope };
  };

  /**
   * How many Pages a preview's definition selects, under the scope and plan its items were read with. `items` is the
   * first page of them: a keyword evaluation that reached the end has already seen them all.
   */
  const countPreview = async (scope: PageListReadScope, input: EvaluationInput, items: FeedItemsResponse): Promise<FeedCountResult> => {
    const { actorId, plan, search, now } = input;
    const { keyword } = plan;
    try {
      if (!keyword) return await deps.pages.countFeedPages({ scope, plan });
      if (items.nextCursor === undefined) return { kind: 'count', value: items.items.length, capped: false };
      const viewer = await searchViewerOf(scope, actorId);
      if (viewer === null || viewer === 'refused' || !search) return { kind: 'unknown' };
      const { rows, next } = await evaluateKeywordFeed({
        driver: search.driver,
        availability: search.availability,
        scope,
        ...viewer,
        plan,
        keyword,
        now,
        limit: FEED_LIMITS.maxCount,
        pages: deps.pages,
      });
      return { kind: 'count', value: Math.min(rows.length, FEED_LIMITS.maxCount), capped: next !== undefined };
    } catch {
      // The error can quote the filter, which holds the member ids of the expanded roles.
      debug('feed preview count failed');
      return { kind: 'unknown' };
    }
  };

  /** The feed as `actorId` may see it; a feed they may not see reads the same as a feed that does not exist. */
  const findVisible = async (actorId: string, feedId: string): Promise<FeedRecord | null> => {
    if (!isValidObjectId(feedId)) return null;
    const record = await deps.feeds.findById(feedId);
    if (record === null || !(await canViewFeedWithRoles(record, actorId, () => deps.roleReader.readViewerRoleIds(actorId)))) return null;
    return record;
  };

  type ScanInput = Readonly<{
    actorId: string;
    scope: PageListReadScope;
    plan: FeedQueryPlan;
    search?: KeywordSearch;
    baselineAt: Date;
    cursor?: FeedPosition;
    deadline: number;
    now: Date;
  }>;

  /** One batch of candidates for a scan, or null when the query or the deadline cut it off. */
  type ScanBatch = Readonly<{ candidates: readonly ScanCandidate[]; more: boolean; next?: FeedPosition }> | null;

  const readMetadataBatch = async ({ scope, plan }: ScanInput, cursor: FeedPosition | undefined, limit: number): Promise<ScanBatch> => {
    const { rows, hasMore } = await deps.pages.findFeedPageRevisions({ scope, plan, limit, ...(cursor ? { cursor } : {}) });
    const candidates = rows.map(({ lastUpdateUserId, ...row }) => ({
      ...row,
      updaterId: lastUpdateUserId,
      position: { updatedAt: row.updatedAt instanceof Date ? row.updatedAt : null, id: row.id },
    }));
    const last = candidates.at(-1);
    return { candidates, more: hasMore, ...(hasMore && last ? { next: last.position } : {}) };
  };

  const readKeywordBatch = async (
    input: ScanInput,
    keyword: NonNullable<FeedQueryPlan['keyword']>,
    viewer: Readonly<NonNullable<ReturnType<FeedSearchViewerResolver>>>,
    cursor: FeedPosition | undefined,
    limit: number,
  ): Promise<ScanBatch> => {
    const { scope, plan, search, now, deadline } = input;
    const { driver, availability } = search as KeywordSearch;
    const result = await raceDeadline(
      evaluateKeywordFeed({
        driver,
        availability,
        scope,
        ...viewer,
        plan,
        keyword,
        now,
        ...(cursor ? { cursor } : {}),
        limit,
        pages: deps.pages,
      }),
      deadline - Date.now(),
    );
    if (result === TIMED_OUT) return null;
    const candidates = result.rows.map((row) => ({
      id: row.id,
      revisionId: row.canonicalRevisionId ?? null,
      updatedAt: row.updatedAt,
      position: positionOfPageRow(row),
      path: row.path,
      updaterId: row.lastUpdateUser?.id ?? null,
    }));
    return { candidates, more: result.next !== undefined, ...(result.next ? { next: result.next } : {}) };
  };

  /**
   * The newest unread pages of a feed, up to the count cap, looking at no more than the window of candidates. Returns
   * null when a keyword feed's reader cannot be described to the search driver.
   */
  const scanUnread = async (input: ScanInput): Promise<UnreadScan | null> => {
    const { actorId, scope, plan, baselineAt, deadline } = input;
    let readBatch = (from: FeedPosition | undefined, limit: number) => readMetadataBatch(input, from, limit);
    let batchSize = FEED_READ_SCAN_BATCH;
    const { keyword } = plan;
    if (keyword) {
      const viewer = await searchViewerOf(scope, actorId);
      if (viewer === null) return null;
      if (viewer === 'refused') return { unread: [], first: null };
      readBatch = (from, limit) => readKeywordBatch(input, keyword, viewer, from, limit);
      batchSize = FEED_READ_COUNT_CAP;
    }

    const unread: UnreadPage[] = [];
    let cursor = input.cursor;
    let looked: FeedPosition | undefined;
    let examined = 0;
    let newest: ScanCandidate | undefined;
    const firstPage = (): FeedScanFirstPage | undefined =>
      newest && newest.updatedAt instanceof Date
        ? { pageId: newest.id, path: newest.path, updatedAt: newest.updatedAt, updaterId: newest.updaterId }
        : undefined;
    const stopped = (stoppedBy: 'window' | 'cut'): UnreadScan => {
      const first = firstPage();
      return { unread, stoppedBy, ...(looked ? { next: looked } : {}), ...(first ? { first } : {}) };
    };
    const ended = (): UnreadScan => {
      const first = newest ? firstPage() : null;
      return { unread, ...(first !== undefined ? { first } : {}) };
    };

    for (let initial = true; ; initial = false) {
      if (!initial && Date.now() >= deadline) return stopped('cut');
      let batch: ScanBatch;
      try {
        batch = await readBatch(cursor, Math.min(batchSize, FEED_READ_SCAN_LIMIT - examined));
      } catch (err) {
        if (!(err instanceof FeedPageQueryTimeoutError)) throw err;
        return stopped('cut');
      }
      if (batch === null) return stopped('cut');
      newest ??= batch.candidates[0];

      const states = await deps.reads.findByUserAndPageIds(
        actorId,
        batch.candidates.map((candidate) => candidate.id),
      );
      for (const [index, candidate] of batch.candidates.entries()) {
        examined++;
        looked = candidate.position;
        const row = states.get(candidate.id);
        if (!isPageUnread({ pageRevisionId: candidate.revisionId, pageUpdatedAt: candidate.updatedAt, baselineAt, row })) continue;
        unread.push({ pageId: candidate.id, revisionId: candidate.revisionId as string, row });
        if (unread.length === FEED_READ_COUNT_CAP) {
          const more = index < batch.candidates.length - 1 || batch.more;
          return more ? stopped('cut') : ended();
        }
      }
      if (!batch.more) return ended();
      // A keyword evaluation can continue past rows it did not return; its own continuation is where the scan stands.
      cursor = batch.next;
      looked = batch.next ?? looked;
      if (examined >= FEED_READ_SCAN_LIMIT) return stopped('window');
    }
  };

  /** Scans a saved definition for one reader, turning every reason it cannot be evaluated into the items refusals. */
  const scanDefinition = async (input: {
    actor: FeedRoleActor;
    catalog: () => Promise<FeedRoleCatalog>;
    definition: StoredFeedDefinition;
    scope: PageListReadScope;
    search: () => ReturnType<typeof readKeywordSearch>;
    baselineAt: Date;
    cursor?: FeedPosition;
    deadline: number;
    now: Date;
  }): Promise<Readonly<{ kind: 'ok'; scan: UnreadScan }> | FeedDefinitionRefusal> => {
    const { actor, catalog, definition, scope, baselineAt, cursor, deadline, now } = input;
    const planned = await planFor({ definition, actor, catalog, now });
    if (!planned.ok) return { kind: 'validation-error', details: planned.details };
    const { plan, expandedRoles } = planned.value;
    let search: KeywordSearch | undefined;
    if (plan.keyword) {
      const found = await input.search();
      if (!found.ok) return { kind: 'unavailable', keywordUnavailableCode: found.reason };
      search = found.value;
    }
    try {
      const scan = await scanUnread({ actorId: actor.actorId, scope, plan, search, baselineAt, cursor, deadline, now });
      return scan ? { kind: 'ok', scan } : { kind: 'unavailable' };
    } catch (err) {
      if (err instanceof FeedKeywordUnavailableError) return { kind: 'unavailable', keywordUnavailableCode: 'unreachable' };
      // The driver error can quote the filter, which holds the member ids of the expanded roles.
      if (expandedRoles) throw new Error('feed scan failed');
      throw err;
    }
  };

  /** Adds each feed's newest page, resolving every updater in one lookup. */
  const withLatest = async (
    counts: FeedUnreadCountsResponse['counts'],
    firstPages: ReadonlyMap<string, FeedScanFirstPage | null>,
  ): Promise<FeedUnreadCountsResponse['counts']> => {
    const updaterIds = [...firstPages.values()].flatMap((page) => (page?.updaterId ? [page.updaterId] : []));
    const userRef = updaterIds.length > 0 ? await userRefs(updaterIds) : undefined;
    const latestOf = (page: FeedScanFirstPage): FeedLatestPage => ({
      path: page.path,
      title: pageDisplayName(page.path) || page.path,
      updatedBy: page.updaterId && userRef ? userRef(page.updaterId) : null,
      updatedAt: page.updatedAt.toISOString(),
    });
    return counts.map((count) => {
      const page = firstPages.get(count.feedId);
      return page === undefined ? count : { ...count, latest: page === null ? null : latestOf(page) };
    });
  };

  const evaluateFeedForDelivery = async (input: EvaluateFeedForDeliveryInput): Promise<FeedDeliveryEvaluation> => {
    const { feed, actorId, since, limit, maxScanRows, now, excludeLastUpdateUser, accept } = input;
    const definition = parseDefinition(feed.definition);
    if (!definition.ok) return { kind: 'validation-error', details: definition.details };
    const actor = { actorId, hasRolesReadScope: true };
    const planned = await planFor({ definition: definition.value, actor, catalog: catalogOf(actor), now });
    if (!planned.ok) return { kind: 'validation-error', details: planned.details };
    const { degraded, expandedRoles } = planned.value;
    const plan: FeedQueryPlan =
      excludeLastUpdateUser === undefined
        ? planned.value.plan
        : {
            ...planned.value.plan,
            exclude: [...planned.value.plan.exclude, { kind: 'user', field: 'lastUpdateUser', userIds: [excludeLastUpdateUser] }],
          };
    let search: KeywordSearch | undefined;
    if (plan.keyword) {
      const found = await readKeywordSearch();
      if (!found.ok) {
        if (found.reason === 'unreachable') return { kind: 'unavailable' };
        return { kind: 'degraded', clauses: [...new Set([...degraded, `match.${plan.keyword.matchIndex}`])], reason: found.reason };
      }
      search = found.value;
    }

    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
    const candidates: PageListRowSource[] = [];
    let cursor: FeedPosition | undefined;
    let newest: FeedPosition | undefined;
    let examined = 0;
    let truncated = false;
    // A keyword evaluation may return no rows yet continue, so the number of batches is bounded too.
    const batchSize = plan.keyword ? limit : FEED_READ_SCAN_BATCH;
    const maxBatches = Math.ceil(maxScanRows / batchSize) + 5;
    try {
      for (let batches = 1; ; batches++) {
        const evaluation: EvaluationInput = {
          actorId,
          credential: { kind: 'web', scopes: ALL_SCOPES },
          plan,
          degraded,
          expandedRoles,
          limit: Math.min(batchSize, maxScanRows - examined),
          now,
          ...(cursor ? { cursor } : {}),
          ...(since ? { since } : {}),
          ...(search ? { search } : {}),
        };
        const found = plan.keyword
          ? await selectByKeyword(scope, evaluation, plan.keyword, search as KeywordSearch)
          : await selectByMetadata(scope, evaluation);
        if (found === null) return { kind: 'unavailable' };
        for (const [index, row] of found.rows.entries()) {
          examined++;
          newest ??= positionOfPageRow(row);
          if (accept && !(await accept(row.id))) continue;
          candidates.push(row);
          if (candidates.length === limit) {
            truncated = index < found.rows.length - 1 || found.next !== undefined;
            break;
          }
        }
        if (candidates.length === limit || found.next === undefined) break;
        if (examined >= maxScanRows || batches >= maxBatches) {
          truncated = true;
          break;
        }
        cursor = found.next;
      }
    } catch (err) {
      if (err instanceof FeedPageQueryTimeoutError || err instanceof FeedKeywordUnavailableError) return { kind: 'unavailable' };
      // The driver error can quote the filter, which holds the member ids of the expanded roles.
      if (expandedRoles) throw new Error('feed delivery evaluation failed');
      throw err;
    }
    return { kind: 'ok', candidates, totalItems: candidates.length, truncated, ...(newest ? { newest } : {}), hasRaw: examined > 0 };
  };

  return {
    evaluateFeedForDelivery,

    countUnreadForVisibleFeeds: async ({ actorId, hasRolesReadScope, now }) => {
      const actor = { actorId, hasRolesReadScope };
      const baselineAt = await ensureReadBaseline(deps.reads, actorId, now);
      const deadline = now.getTime() + FEED_READ_COUNTS_BUDGET_MS;
      const roleIds = await deps.roleReader.readViewerRoleIds(actorId);
      const { rows, hasMore } = await deps.feeds.listVisibleWithDefinition({ actorId, scope: 'all', limit: FEED_READ_COUNTS_MAX_FEEDS, roleIds });
      const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
      const catalog = catalogOf(actor);
      let keywordSearch: ReturnType<typeof readKeywordSearch> | undefined;
      const search = () => (keywordSearch ??= readKeywordSearch());
      const counts: FeedUnreadCountsResponse['counts'] = [];
      let truncated = hasMore;
      const firstPages = new Map<string, FeedScanFirstPage | null>();
      for (const record of rows) {
        if (Date.now() >= deadline) {
          truncated = true;
          break;
        }
        const definition = parseDefinition(record.definition);
        const result = definition.ok
          ? await scanDefinition({ actor, catalog, definition: definition.value, scope, search, baselineAt, deadline, now })
          : undefined;
        if (result?.kind !== 'ok') {
          truncated = true;
          continue;
        }
        if (result.scan.first !== undefined) firstPages.set(record.id, result.scan.first);
        // An examined window is not truncation: a feed with more matches than the window would never stop reporting it.
        counts.push({ feedId: record.id, count: result.scan.unread.length, truncated: result.scan.stoppedBy === 'cut' });
      }
      return { counts: await withLatest(counts, firstPages), truncated };
    },

    markFeedRead: async ({ actorId, feedId, request, now }) => {
      if ((await findVisible(actorId, feedId)) === null) return { kind: 'not-found' };
      await ensureReadBaseline(deps.reads, actorId, now);
      const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
      const found = await deps.pages.readReadablePageRevisions(scope, request.page_ids.filter(isValidObjectId));
      const readable = new Map(found.map((page) => [page.pageId, page.revisionId]));
      const updated = new Set<string>();
      const rows: { pageId: string; lastReadRevisionId: string; readAt: Date }[] = [];
      for (const [pageId, revisionId] of readable) {
        if (revisionId === null) continue;
        const seen = request.revision_ids?.[pageId];
        if (seen !== undefined && seen !== revisionId) updated.add(pageId);
        else rows.push({ pageId, lastReadRevisionId: revisionId, readAt: now });
      }
      await deps.reads.setReadStates({ userId: actorId, rows });
      const results = request.page_ids.map((pageId) =>
        updated.has(pageId) ? { pageId, marked: false, updated: true } : { pageId, marked: readable.has(pageId) },
      );
      return { kind: 'ok', response: { results } };
    },

    markFeedAllRead: async ({ actorId, hasRolesReadScope, feedId, request, now }) => {
      const record = await findVisible(actorId, feedId);
      if (record === null) return { kind: 'not-found' };
      const baselineAt = await ensureReadBaseline(deps.reads, actorId, now);
      const definition = parseDefinition(record.definition);
      if (!definition.ok) return { kind: 'validation-error', details: definition.details };
      const positions = decodePositions({ cursor: request.cursor });
      if (!positions.ok) return { kind: 'validation-error', details: positions.details };
      const actor = { actorId, hasRolesReadScope };
      const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
      const result = await scanDefinition({
        actor,
        catalog: catalogOf(actor),
        definition: definition.value,
        scope,
        search: readKeywordSearch,
        baselineAt,
        ...positions.value,
        deadline: now.getTime() + FEED_READ_SCAN_DEADLINE_MS,
        now,
      });
      if (result.kind !== 'ok') return result;
      const { unread, stoppedBy, next } = result.scan;
      // The revision the scan saw, not the current one: a page updated since stays unread.
      await deps.reads.setReadStates({
        userId: actorId,
        rows: unread.map(({ pageId, revisionId }) => ({ pageId, lastReadRevisionId: revisionId, readAt: now })),
      });
      const changes: FeedReadAllChange[] = unread.map(({ pageId, row }) => ({
        pageId,
        previousRevisionId: row?.lastReadRevisionId ?? null,
        previousReadAt: row?.readAt?.toISOString() ?? null,
      }));
      return {
        kind: 'ok',
        response: { changes, count: changes.length, truncated: stoppedBy !== undefined, ...(next ? { nextCursor: encodeFeedCursor(next) } : {}) },
      };
    },

    undoFeedAllRead: async ({ actorId, feedId, request, now }) => {
      if ((await findVisible(actorId, feedId)) === null) return { kind: 'not-found' };
      await ensureReadBaseline(deps.reads, actorId, now);
      const rows = request.changes
        .filter((change) => isValidObjectId(change.pageId))
        .map((change) => ({
          pageId: change.pageId,
          lastReadRevisionId: change.previousRevisionId,
          readAt: change.previousReadAt === null ? null : new Date(change.previousReadAt),
        }));
      await deps.reads.setReadStates({ userId: actorId, rows });
      return { kind: 'ok', response: { restored: rows.length } };
    },

    readRoleCatalog: (actor) => deps.roleReader.readCatalog(actor),
    getKeywordAvailability: () => getFeedKeywordAvailability(deps.search.getDriver()),

    createFeed: async ({ actorId, hasRolesReadScope, request }) => {
      const catalog = catalogOf({ actorId, hasRolesReadScope });
      const definition = await resolveDefinition(request.definition, catalog);
      if (!definition.ok) return { kind: 'validation-error', details: definition.details };
      const keyword = await keywordSearchFor(definition.value);
      if (!keyword.ok) return keyword.refusal;
      if (request.audience !== undefined && request.visibility !== 'restricted') {
        return { kind: 'validation-error', details: fieldError('audience', [AUDIENCE_NEEDS_RESTRICTED]) };
      }
      let sharedWith: FeedSharedWith = { userIds: [], roleIds: [] };
      if (request.visibility === 'restricted') {
        const audience = await resolveAudience(request.audience, actorId, catalog);
        if (!audience.ok) return { kind: 'validation-error', details: audience.details };
        sharedWith = audience.value;
      }
      if ((await deps.feeds.countByOwner(actorId)) >= FEED_LIMITS.maxFeedsPerOwner) {
        return {
          kind: 'validation-error',
          details: { fieldErrors: {}, formErrors: [`You can own at most ${FEED_LIMITS.maxFeedsPerOwner} feeds`] },
        };
      }
      const record = await deps.feeds.create({
        ownerId: actorId,
        name: request.name,
        description: request.description ?? null,
        visibility: request.visibility,
        sharedWith,
        definition: definition.value,
      });
      return { kind: 'ok', response: await toResponse(record, true, catalog, actorId) };
    },

    getFeed: async ({ actorId, hasRolesReadScope, feedId }) => {
      const record = await findVisible(actorId, feedId);
      if (record === null) return { kind: 'not-found' };
      return { kind: 'ok', response: await toResponse(record, false, catalogOf({ actorId, hasRolesReadScope }), actorId) };
    },

    listFeeds: async ({ actorId, query }) => {
      const positions = decodePositions({ cursor: query.cursor });
      if (!positions.ok) return { kind: 'validation-error', details: positions.details };
      const roleIds = query.scope === 'mine' ? [] : await deps.roleReader.readViewerRoleIds(actorId);
      const { rows, hasMore } = await deps.feeds.listVisible({
        actorId,
        roleIds,
        scope: query.scope,
        limit: query.limit,
        ...(positions.value.cursor ? { position: positions.value.cursor } : {}),
      });
      const [ref, notifications] = await Promise.all([userRefs(rows.map((row) => row.ownerId)), deps.feedNotifications.findByFeeds(rows.map((row) => row.id))]);
      const notificationByFeed = new Map(notifications.map((notification) => [notification.feedId, notification]));
      const last = rows.at(-1);
      return {
        kind: 'ok',
        response: {
          feeds: rows.map((row) => toSummary(row, ref(row.ownerId), notificationByFeed.get(row.id) ?? null, actorId)),
          ...(hasMore && last ? { nextCursor: encodeFeedCursor({ updatedAt: last.updatedAt, id: last.id }) } : {}),
        },
      };
    },

    updateFeed: async ({ actorId, hasRolesReadScope, feedId, request }) => {
      const record = await findVisible(actorId, feedId);
      if (record === null) return { kind: 'not-found' };
      if (record.ownerId !== actorId) return { kind: 'forbidden' };

      const catalog = catalogOf({ actorId, hasRolesReadScope });
      let definition: StoredFeedDefinition | undefined;
      if (request.definition !== undefined) {
        const resolved = await resolveDefinition(request.definition, catalog);
        if (!resolved.ok) return { kind: 'validation-error', details: resolved.details };
        const keyword = await keywordSearchFor(resolved.value);
        if (!keyword.ok) return keyword.refusal;
        definition = resolved.value;
      }
      const visibility = request.visibility ?? record.visibility;
      let sharedWith: FeedSharedWith | undefined;
      if (request.audience !== undefined) {
        if (visibility !== 'restricted') return { kind: 'validation-error', details: fieldError('audience', [AUDIENCE_NEEDS_RESTRICTED]) };
        const audience = await resolveAudience(request.audience, actorId, catalog);
        if (!audience.ok) return { kind: 'validation-error', details: audience.details };
        sharedWith = audience.value;
      } else if (visibility === 'restricted' && record.visibility !== 'restricted') {
        return { kind: 'validation-error', details: fieldError('visibility', ['visibility: restricted needs audience']) };
      } else if (visibility !== 'restricted' && record.visibility === 'restricted') {
        sharedWith = { userIds: [], roleIds: [] };
      }
      // The two are written together. Naming `restricted` on a restricted feed writes neither: writing the visibility
      // alone could restore it over a concurrent change that emptied the audience.
      const visibilityPatch: FeedUpdateInput =
        sharedWith !== undefined ? { visibility, sharedWith } : visibility !== 'restricted' && request.visibility !== undefined ? { visibility } : {};
      const patch: FeedUpdateInput = {
        ...(request.name !== undefined ? { name: request.name } : {}),
        ...(request.description !== undefined ? { description: request.description } : {}),
        ...visibilityPatch,
        ...(definition !== undefined ? { definition } : {}),
      };
      if (Object.keys(patch).length === 0) return { kind: 'ok', response: await toResponse(record, true, catalog, actorId) };
      // What is kept is described by the catalog read before the write.
      if ((definition === undefined && hasRoles(record.definition)) || record.sharedWith.roleIds.length > 0) await catalog();
      const written = await deps.feeds.updateByOwner(feedId, actorId, patch, request.version === undefined ? undefined : { expectedVersion: request.version });
      if (written.kind === 'not-found') return { kind: 'not-found' };
      if (written.kind === 'conflict') return { kind: 'conflict', response: await toResponse(written.record, false, catalog, actorId) };
      deps.signal({ ownerId: written.record.ownerId, feedId });
      return { kind: 'ok', response: await toResponse(written.record, true, catalog, actorId) };
    },

    deleteFeed: async ({ actorId, feedId }) => {
      const record = await findVisible(actorId, feedId);
      if (record === null) return { kind: 'not-found' };
      if (record.ownerId !== actorId) return { kind: 'forbidden' };
      if (!(await deps.feeds.deleteByOwner(feedId, actorId))) return { kind: 'not-found' };
      deps.signal({ ownerId: record.ownerId, feedId });
      return { kind: 'ok' };
    },

    deleteFeedAsAdmin: async ({ actorId, feedId }) => {
      if (!isValidObjectId(feedId)) return { kind: 'not-found' };
      const record = await deps.feeds.findById(feedId);
      if (record === null) return { kind: 'not-found' };
      // This read only chooses whether Roles are needed; the deletion decides on the row as it then is.
      const roleIds = decideFeedView(record, actorId) === 'read-roles' ? await deps.roleReader.readViewerRoleIds(actorId) : [];
      const deleted = await deps.feeds.deleteVisibleAsAdmin(feedId, { userId: actorId, roleIds });
      if (deleted === null) return { kind: 'not-found' };
      deps.signal({ ownerId: deleted.ownerId, feedId });
      return { kind: 'ok' };
    },

    previewFeed: async ({ actorId, hasRolesReadScope, credential, request, now }) => {
      const actor = { actorId, hasRolesReadScope };
      const catalog = catalogOf(actor);
      const definition = await resolveDefinition(request.definition, catalog);
      if (!definition.ok) return { kind: 'validation-error', details: definition.details };
      const keyword = await keywordSearchFor(definition.value);
      if (!keyword.ok) return keyword.refusal;
      const positions = decodePositions({ cursor: request.cursor });
      if (!positions.ok) return { kind: 'validation-error', details: positions.details };
      const planned = await planFor({ definition: definition.value, actor, catalog, now });
      if (!planned.ok) return { kind: 'validation-error', details: planned.details };
      const evaluation: EvaluationInput = { actorId, credential, ...planned.value, limit: request.limit, ...positions.value, now, search: keyword.search };
      const evaluated = await evaluate(evaluation);
      if (evaluated.kind !== 'ok') return evaluated;
      const { response, scope } = evaluated;
      if (request.cursor !== undefined) return { kind: 'ok', response };
      const count = await countPreview(scope, evaluation, response);
      return { kind: 'ok', response: count.kind === 'count' ? { ...response, count: { value: count.value, capped: count.capped } } : response };
    },

    listFeedItems: async ({ actorId, hasRolesReadScope, credential, feedId, query, now }) => {
      const record = await findVisible(actorId, feedId);
      if (record === null) return { kind: 'not-found' };
      const definition = parseDefinition(record.definition);
      if (!definition.ok) return { kind: 'validation-error', details: definition.details };
      const positions = decodePositions({ cursor: query.cursor, since: query.since });
      if (!positions.ok) return { kind: 'validation-error', details: positions.details };
      const actor = { actorId, hasRolesReadScope };
      const planned = await planFor({ definition: definition.value, actor, catalog: catalogOf(actor), now });
      if (!planned.ok) return { kind: 'validation-error', details: planned.details };
      const { plan, degraded } = planned.value;
      const read = { baselineAt: await ensureReadBaseline(deps.reads, actorId, now), unreadOnly: query.unread };
      let search: KeywordSearch | undefined;
      if (plan.keyword) {
        const found = await readKeywordSearch();
        if (!found.ok) {
          if (found.reason === 'unreachable') return { kind: 'unavailable', keywordUnavailableCode: found.reason };
          // A saved feed stays readable: it says which clause cannot be evaluated instead of failing.
          const clauses = [...new Set([...degraded, `match.${plan.keyword.matchIndex}`])];
          return { kind: 'ok', response: { items: [], degraded: { clauses } } };
        }
        search = found.value;
      }
      const evaluated = await evaluate({
        actorId,
        credential,
        ...planned.value,
        limit: query.limit,
        ...positions.value,
        now,
        search,
        read,
        withExcerpt: true,
      });
      return evaluated.kind === 'ok' ? { kind: 'ok', response: evaluated.response } : evaluated;
    },
  };
};
