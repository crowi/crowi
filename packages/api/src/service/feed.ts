import {
  type CreateFeedRequest,
  FEED_LIMITS,
  type FeedCondition,
  type FeedDefinition,
  FeedDefinitionSchema,
  type FeedDegraded,
  type FeedItemsRequest,
  type FeedItemsResponse,
  type FeedKeywordUnavailableCode,
  type FeedListResponse,
  type FeedPreviewRequest,
  type FeedResponse,
  type FeedResponseDefinition,
  type FeedRoleRef,
  type FeedSummary,
  type FeedUserRef,
  feedValidationDetails,
  type ListFeedsRequest,
  type UpdateFeedRequest,
} from '@crowi/api-contract';
import type { SearchDriver } from '@crowi/plugin-api';
import { z } from 'zod';

import type { FeedRecord, FeedRepository, FeedSummaryRecord, FeedUpdateInput } from 'src/repository/feed-repository';
import { FeedPageQueryTimeoutError, type PageListRowSource, type PageRepository } from 'src/repository/page-repository';
import type { UserProfileRow, UserRepository } from 'src/repository/user-repository';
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
import { isViewableUserStatus } from 'src/service/user-profile-status';
import { isValidObjectId } from 'src/util/object-id';
import { toPageListRowResponse } from 'src/util/page-list-response';
import { isDeletedUserStatus } from 'src/util/response-fields';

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
  | Readonly<{ kind: 'forbidden' }>;
export type FeedDeleteResult = Readonly<{ kind: 'ok' }> | Readonly<{ kind: 'not-found' }> | Readonly<{ kind: 'forbidden' }>;
export type FeedAdminDeleteResult = Readonly<{ kind: 'ok' }> | Readonly<{ kind: 'not-found' }>;
export type FeedPreviewResult = Readonly<{ kind: 'ok'; response: FeedItemsResponse }> | FeedDefinitionRefusal;
export type FeedItemsResult = Readonly<{ kind: 'ok'; response: FeedItemsResponse }> | Readonly<{ kind: 'not-found' }> | FeedDefinitionRefusal;

export const FEED_WORKSPACE_NOTICE =
  'This feed is shared with the workspace. Its name, description, path values, usernames and keyword are visible to every active user, whatever pages they can read. Role names are visible only to readers who can select those roles. Other role entries are hidden and their conditions may be only partially evaluated. Each reader sees only pages they can read. Readers may infer role membership from the authors of matching pages they can read. Do not share a feed if this disclosure is inappropriate.';

export const FEED_ROLES_UNAVAILABLE_REASON = 'Role conditions require page access policies.';
const ROLE_NOT_AVAILABLE_MESSAGE = 'Role is not available to the caller.';

export type FeedServiceDependencies = Readonly<{
  feeds: FeedRepository;
  /** The same repository instance `access` was built from: caller access finds each row's evidence in it. */
  pages: Pick<PageRepository, 'findFeedPage' | 'findFeedCandidates' | 'findReadableFeedPositions'>;
  users: Pick<UserRepository, 'findByUsernames' | 'findByIds'>;
  authorizer: PageListReadAuthorizer;
  access: Pick<PageListAccessAuthorizer, 'projectCallerAccess'>;
  relations: PageListRelationDependencies;
  roleReader: FeedRoleReader;
  /** The active search driver, read once per request, and the bridge from a list scope to what it filters with. */
  search: Readonly<{ getDriver: () => SearchDriver | null | undefined; resolveViewer: FeedSearchViewerResolver }>;
}>;
export type FeedServices = Readonly<{
  createFeed: (input: CreateFeedServiceInput) => Promise<FeedCreateResult>;
  getFeed: (input: GetFeedServiceInput) => Promise<FeedGetResult>;
  listFeeds: (input: ListFeedsServiceInput) => Promise<FeedListResult>;
  updateFeed: (input: UpdateFeedServiceInput) => Promise<FeedUpdateResult>;
  deleteFeed: (input: DeleteFeedServiceInput) => Promise<FeedDeleteResult>;
  deleteWorkspaceFeed: (input: { feedId: string }) => Promise<FeedAdminDeleteResult>;
  previewFeed: (input: PreviewFeedServiceInput) => Promise<FeedPreviewResult>;
  listFeedItems: (input: ListFeedItemsServiceInput) => Promise<FeedItemsResult>;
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

const toSummary = (record: FeedSummaryRecord, owner: FeedUserRef): FeedSummary => ({
  id: record.id,
  owner,
  name: record.name,
  description: record.description,
  visibility: record.visibility,
  createdAt: record.createdAt.toISOString(),
  updatedAt: record.updatedAt.toISOString(),
});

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

  const toResponse = async (record: FeedRecord, withNotice: boolean, catalog: () => Promise<FeedRoleCatalog>): Promise<FeedResponse> => {
    const userRef = await userRefs([record.ownerId, ...clausesOf(record.definition).flatMap(({ condition }) => usersOf(condition))]);
    let roleRef = (_id: string): FeedRoleRef => ({ hidden: true });
    let degraded: FeedDegraded | undefined;
    if (hasRoles(record.definition)) {
      const visible = await catalog();
      const names = new Map(visible.roles.map((role) => [role.id, role.name]));
      roleRef = (id) => {
        const name = names.get(id);
        return name === undefined ? { hidden: true } : { id, name };
      };
      const { degraded: clauses } = resolveRoleSelectors(record.definition, visible);
      if (clauses.length > 0) degraded = { clauses, ...(visible.available ? {} : { roleConditionsUnavailable: true }) };
    }
    return {
      feed: {
        ...toSummary(record, userRef(record.ownerId)),
        definition: toResponseDefinition(record.definition, userRef, roleRef),
        ...(degraded ? { degraded } : {}),
      },
      ...(withNotice && record.visibility === 'workspace' ? { notice: FEED_WORKSPACE_NOTICE } : {}),
    };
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
    const usernames = [...new Set(clauses.flatMap(({ condition }) => usersOf(condition)))];
    const rows = usernames.length === 0 ? [] : await deps.users.findByUsernames(usernames);
    const userIds = new Map(rows.filter((row) => isViewableUserStatus(row.status)).map((row) => [row.username, row.id]));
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

  const selectByKeyword = async (
    scope: PageListReadScope,
    input: EvaluationInput,
    keyword: NonNullable<FeedQueryPlan['keyword']>,
    { driver, availability }: KeywordSearch,
  ): Promise<KeywordFeedEvaluationResult | null> => {
    const { actorId, plan, now, cursor, since, limit } = input;
    const [reader] = await deps.users.findByIds([actorId]);
    if (!reader?.username) return null;
    const viewer = deps.search.resolveViewer(scope, reader.username);
    if (viewer === null) return { rows: [] };
    return evaluateKeywordFeed({
      driver,
      availability,
      actorId,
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

  const toItemsResponse = async (
    scope: PageListReadScope,
    rows: readonly PageListRowSource[],
    { actorId, credential, degraded }: EvaluationInput,
    positions: Pick<KeywordFeedEvaluationResult, 'next' | 'newest'>,
  ): Promise<FeedItemsResponse> => {
    const [relationsOf, accessMaps] = await Promise.all([
      readPageRelationCounts(
        deps.relations,
        rows.map((row) => row.id),
        actorId,
      ),
      rows.length === 0 ? Promise.resolve([]) : deps.access.projectCallerAccess([{ scope, rows }], credential),
    ]);
    const access = accessMaps[0];
    return {
      items: rows.map((row) => ({ ...toPageListRowResponse({ ...row, ...relationsOf(row.id) }), access: access?.get(row.id) ?? null })),
      ...(positions.next ? { nextCursor: encodeFeedCursor(positions.next) } : {}),
      ...(positions.newest ? { newestCursor: encodeFeedCursor(positions.newest) } : {}),
      ...(degraded.length > 0 ? { degraded: { clauses: degraded } } : {}),
    };
  };

  const evaluate = async (input: EvaluationInput): Promise<Readonly<{ kind: 'ok'; response: FeedItemsResponse }> | FeedDefinitionRefusal> => {
    const { actorId, plan, expandedRoles, search } = input;
    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
    let found: KeywordFeedEvaluationResult | null;
    try {
      if (plan.keyword) {
        if (!search) throw new Error('a keyword plan needs a search driver');
        found = await selectByKeyword(scope, input, plan.keyword, search);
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
    return { kind: 'ok', response: await toItemsResponse(scope, found.rows, input, found) };
  };

  /** The feed as `actorId` may see it; a feed they may not see reads the same as a feed that does not exist. */
  const findVisible = async (actorId: string, feedId: string): Promise<FeedRecord | null> => {
    if (!isValidObjectId(feedId)) return null;
    const record = await deps.feeds.findById(feedId);
    if (record === null || (record.visibility === 'private' && record.ownerId !== actorId)) return null;
    return record;
  };

  return {
    readRoleCatalog: (actor) => deps.roleReader.readCatalog(actor),
    getKeywordAvailability: () => getFeedKeywordAvailability(deps.search.getDriver()),

    createFeed: async ({ actorId, hasRolesReadScope, request }) => {
      const catalog = catalogOf({ actorId, hasRolesReadScope });
      const definition = await resolveDefinition(request.definition, catalog);
      if (!definition.ok) return { kind: 'validation-error', details: definition.details };
      const keyword = await keywordSearchFor(definition.value);
      if (!keyword.ok) return keyword.refusal;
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
        definition: definition.value,
      });
      return { kind: 'ok', response: await toResponse(record, true, catalog) };
    },

    getFeed: async ({ actorId, hasRolesReadScope, feedId }) => {
      const record = await findVisible(actorId, feedId);
      return record === null ? { kind: 'not-found' } : { kind: 'ok', response: await toResponse(record, false, catalogOf({ actorId, hasRolesReadScope })) };
    },

    listFeeds: async ({ actorId, query }) => {
      const positions = decodePositions({ cursor: query.cursor });
      if (!positions.ok) return { kind: 'validation-error', details: positions.details };
      const { rows, hasMore } = await deps.feeds.listVisible({
        actorId,
        scope: query.scope,
        limit: query.limit,
        ...(positions.value.cursor ? { position: positions.value.cursor } : {}),
      });
      const ref = await userRefs(rows.map((row) => row.ownerId));
      const last = rows.at(-1);
      return {
        kind: 'ok',
        response: {
          feeds: rows.map((row) => toSummary(row, ref(row.ownerId))),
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
      const patch: FeedUpdateInput = {
        ...(request.name !== undefined ? { name: request.name } : {}),
        ...(request.description !== undefined ? { description: request.description } : {}),
        ...(request.visibility !== undefined ? { visibility: request.visibility } : {}),
        ...(definition !== undefined ? { definition } : {}),
      };
      if (Object.keys(patch).length === 0) return { kind: 'ok', response: await toResponse(record, true, catalog) };
      // A kept definition is described by the catalog read before the write.
      if (definition === undefined && hasRoles(record.definition)) await catalog();
      const updated = await deps.feeds.updateByOwner(feedId, actorId, patch);
      return updated === null ? { kind: 'not-found' } : { kind: 'ok', response: await toResponse(updated, true, catalog) };
    },

    deleteFeed: async ({ actorId, feedId }) => {
      const record = await findVisible(actorId, feedId);
      if (record === null) return { kind: 'not-found' };
      if (record.ownerId !== actorId) return { kind: 'forbidden' };
      return (await deps.feeds.deleteByOwner(feedId, actorId)) ? { kind: 'ok' } : { kind: 'not-found' };
    },

    deleteWorkspaceFeed: async ({ feedId }) => {
      if (!isValidObjectId(feedId)) return { kind: 'not-found' };
      return (await deps.feeds.deleteWorkspaceById(feedId)) ? { kind: 'ok' } : { kind: 'not-found' };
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
      return evaluate({ actorId, credential, ...planned.value, limit: request.limit, ...positions.value, now, search: keyword.search });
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
      return evaluate({ actorId, credential, ...planned.value, limit: query.limit, ...positions.value, now, search });
    },
  };
};
