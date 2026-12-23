import {
  type CreateFeedRequest,
  FEED_LIMITS,
  type FeedCondition,
  type FeedDefinition,
  FeedDefinitionSchema,
  type FeedItemsRequest,
  type FeedItemsResponse,
  type FeedListResponse,
  type FeedPreviewRequest,
  type FeedResponse,
  type FeedResponseDefinition,
  type FeedSummary,
  type FeedUserRef,
  feedValidationDetails,
  type ListFeedsRequest,
  type UpdateFeedRequest,
} from '@crowi/api-contract';
import { z } from 'zod';

import type { FeedRecord, FeedRepository, FeedSummaryRecord, FeedUpdateInput } from 'src/repository/feed-repository';
import { FeedPageQueryTimeoutError, type PageRepository } from 'src/repository/page-repository';
import type { UserProfileRow, UserRepository } from 'src/repository/user-repository';
import { decodeFeedCursor, encodeFeedCursor, FeedCursorDecodeError, type FeedPosition, positionOfPageRow } from 'src/service/feed-cursor';
import { compileFeedQueryPlan, FeedPlanValidationError, type FeedQueryPlan, type StoredFeedDefinition } from 'src/service/feed-query-plan';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import { issuePageListScope, type PageListAccessAuthorizer, type PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import { type PageListRelationDependencies, readPageRelationCounts } from 'src/service/page-list-relations';
import { isViewableUserStatus } from 'src/service/user-profile-status';
import { isValidObjectId } from 'src/util/object-id';
import { toPageListRowResponse } from 'src/util/page-list-response';
import { isDeletedUserStatus } from 'src/util/response-fields';

export type FeedValidationDetails = Readonly<{ fieldErrors: Record<string, string[]>; formErrors: string[] }>;
export type CreateFeedServiceInput = Readonly<{ actorId: string; request: CreateFeedRequest }>;
export type GetFeedServiceInput = Readonly<{ actorId: string; feedId: string }>;
export type ListFeedsServiceInput = Readonly<{ actorId: string; query: ListFeedsRequest }>;
export type UpdateFeedServiceInput = Readonly<{ actorId: string; feedId: string; request: UpdateFeedRequest }>;
export type DeleteFeedServiceInput = Readonly<{ actorId: string; feedId: string }>;
export type PreviewFeedServiceInput = Readonly<{ actorId: string; credential: CallerAccessCredential; request: FeedPreviewRequest; now: Date }>;
export type ListFeedItemsServiceInput = Readonly<{
  actorId: string;
  credential: CallerAccessCredential;
  feedId: string;
  query: FeedItemsRequest;
  now: Date;
}>;
export type FeedCreateResult = Readonly<{ kind: 'ok'; response: FeedResponse }> | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>;
export type FeedGetResult = Readonly<{ kind: 'ok'; response: FeedResponse }> | Readonly<{ kind: 'not-found' }>;
export type FeedListResult = Readonly<{ kind: 'ok'; response: FeedListResponse }> | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>;
export type FeedUpdateResult =
  | Readonly<{ kind: 'ok'; response: FeedResponse }>
  | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>
  | Readonly<{ kind: 'not-found' }>
  | Readonly<{ kind: 'forbidden' }>;
export type FeedDeleteResult = Readonly<{ kind: 'ok' }> | Readonly<{ kind: 'not-found' }> | Readonly<{ kind: 'forbidden' }>;
export type FeedAdminDeleteResult = Readonly<{ kind: 'ok' }> | Readonly<{ kind: 'not-found' }>;
export type FeedPreviewResult =
  | Readonly<{ kind: 'ok'; response: FeedItemsResponse }>
  | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>
  | Readonly<{ kind: 'unavailable' }>;
export type FeedItemsResult =
  | Readonly<{ kind: 'ok'; response: FeedItemsResponse }>
  | Readonly<{ kind: 'not-found' }>
  | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>
  | Readonly<{ kind: 'unavailable' }>;

export const FEED_WORKSPACE_NOTICE =
  'This feed is shared with the workspace. Its name, description, and every string in its definition (path values, usernames, and keyword) are visible to every active user, whatever pages those users can read.';

export type FeedServiceDependencies = Readonly<{
  feeds: FeedRepository;
  /** The same repository instance `access` was built from: caller access finds each row's evidence in it. */
  pages: Pick<PageRepository, 'findFeedPage'>;
  users: Pick<UserRepository, 'findByUsernames' | 'findByIds'>;
  authorizer: PageListReadAuthorizer;
  access: Pick<PageListAccessAuthorizer, 'projectCallerAccess'>;
  relations: PageListRelationDependencies;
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

const clausesOf = (definition: FeedDefinition): { condition: FeedCondition; path: string }[] => [
  ...definition.match.map((condition, i) => ({ condition, path: `match.${i}` })),
  ...(definition.exclude ?? []).map((condition, i) => ({ condition, path: `exclude.${i}` })),
];

const usersOf = (condition: FeedCondition): readonly string[] =>
  condition.field === 'author' || condition.field === 'lastUpdater' ? (condition.users ?? []) : [];

const mapUsers = (definition: FeedDefinition, replace: (username: string) => string): StoredFeedDefinition => {
  const map = (condition: FeedCondition): FeedCondition =>
    (condition.field === 'author' || condition.field === 'lastUpdater') && condition.users !== undefined
      ? { ...condition, users: condition.users.map(replace) }
      : condition;
  return { ...definition, match: definition.match.map(map), ...(definition.exclude ? { exclude: definition.exclude.map(map) } : {}) };
};

const toUserRef = (id: string, row: UserProfileRow | undefined): FeedUserRef =>
  row === undefined || isDeletedUserStatus(row.status)
    ? { id, username: '', name: '', deleted: true }
    : { id, username: row.username ?? '', name: row.name ?? '' };

const toResponseDefinition = (definition: StoredFeedDefinition, ref: (id: string) => FeedUserRef): FeedResponseDefinition => {
  const map = (condition: FeedCondition) => {
    if (condition.field !== 'author' && condition.field !== 'lastUpdater') return condition;
    return {
      ...condition,
      ...(condition.users !== undefined ? { users: condition.users.map(ref) } : {}),
      // Phase 1 rejects role conditions on write, so a stored role is never named.
      ...(condition.field === 'author' && condition.roles !== undefined ? { roles: condition.roles.map((id) => ({ id, hidden: true as const })) } : {}),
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

  const toResponse = async (record: FeedRecord, withNotice: boolean): Promise<FeedResponse> => {
    const ref = await userRefs([record.ownerId, ...clausesOf(record.definition).flatMap(({ condition }) => usersOf(condition))]);
    return {
      feed: { ...toSummary(record, ref(record.ownerId)), definition: toResponseDefinition(record.definition, ref) },
      ...(withNotice && record.visibility === 'workspace' ? { notice: FEED_WORKSPACE_NOTICE } : {}),
    };
  };

  /** Validates a definition as sent and replaces each username with the id of an account anyone may look up. */
  const resolveDefinition = async (definition: unknown): Promise<Checked<StoredFeedDefinition>> => {
    const parsed = parseDefinition(definition);
    if (!parsed.ok) return parsed;
    const clauses = clausesOf(parsed.value);
    const usernames = [...new Set(clauses.flatMap(({ condition }) => usersOf(condition)))];
    const rows = usernames.length === 0 ? [] : await deps.users.findByUsernames(usernames);
    const ids = new Map(rows.filter((row) => isViewableUserStatus(row.status)).map((row) => [row.username, row.id]));
    const unknown = clauses.flatMap(({ condition, path }) =>
      usersOf(condition).flatMap((username, i) => (ids.has(username) ? [] : [`definition.${path}.users.${i}: no user named ${JSON.stringify(username)}`])),
    );
    if (unknown.length > 0) return { ok: false, details: fieldError('definition', unknown) };
    const stored = mapUsers(parsed.value, (username) => ids.get(username) as string);
    // Ids are longer than short usernames; a definition that fit on the wire must also fit as stored.
    if (new TextEncoder().encode(JSON.stringify(stored)).length > FEED_LIMITS.maxDefinitionBytes) {
      return { ok: false, details: fieldError('definition', [`definition: must be at most ${FEED_LIMITS.maxDefinitionBytes} bytes when serialized`]) };
    }
    return { ok: true, value: stored };
  };

  const compile = (definition: StoredFeedDefinition, readerId: string, now: Date): Checked<FeedQueryPlan> => {
    try {
      return { ok: true, value: compileFeedQueryPlan({ definition, readerId, now }) };
    } catch (err) {
      if (!(err instanceof FeedPlanValidationError)) throw err;
      return { ok: false, details: fieldError('definition', [`definition.${err.path}: ${err.message}`]) };
    }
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

  const evaluate = async (input: {
    actorId: string;
    credential: CallerAccessCredential;
    plan: FeedQueryPlan;
    cursor?: FeedPosition;
    since?: FeedPosition;
    limit: number;
  }): Promise<Readonly<{ kind: 'ok'; response: FeedItemsResponse }> | Readonly<{ kind: 'unavailable' }>> => {
    const { actorId, credential, plan, cursor, since, limit } = input;
    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
    let found: Awaited<ReturnType<PageRepository['findFeedPage']>>;
    try {
      found = await deps.pages.findFeedPage({ scope, plan, limit, ...(cursor ? { cursor } : {}), ...(since ? { since } : {}) });
    } catch (err) {
      if (err instanceof FeedPageQueryTimeoutError) return { kind: 'unavailable' };
      throw err;
    }
    const { rows, hasMore } = found;
    const [relationsOf, accessMaps] = await Promise.all([
      readPageRelationCounts(
        deps.relations,
        rows.map((row) => row.id),
        actorId,
      ),
      rows.length === 0 ? Promise.resolve([]) : deps.access.projectCallerAccess([{ scope, rows }], credential),
    ]);
    const access = accessMaps[0];
    const last = rows.at(-1);
    return {
      kind: 'ok',
      response: {
        items: rows.map((row) => ({ ...toPageListRowResponse({ ...row, ...relationsOf(row.id) }), access: access?.get(row.id) ?? null })),
        ...(hasMore && last ? { nextCursor: encodeFeedCursor(positionOfPageRow(last)) } : {}),
        ...(cursor === undefined && rows.length > 0 ? { newestCursor: encodeFeedCursor(positionOfPageRow(rows[0])) } : {}),
      },
    };
  };

  /** The feed as `actorId` may see it; a feed they may not see reads the same as a feed that does not exist. */
  const findVisible = async (actorId: string, feedId: string): Promise<FeedRecord | null> => {
    if (!isValidObjectId(feedId)) return null;
    const record = await deps.feeds.findById(feedId);
    if (record === null || (record.visibility === 'private' && record.ownerId !== actorId)) return null;
    return record;
  };

  return {
    createFeed: async ({ actorId, request }) => {
      const definition = await resolveDefinition(request.definition);
      if (!definition.ok) return { kind: 'validation-error', details: definition.details };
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
      return { kind: 'ok', response: await toResponse(record, true) };
    },

    getFeed: async ({ actorId, feedId }) => {
      const record = await findVisible(actorId, feedId);
      return record === null ? { kind: 'not-found' } : { kind: 'ok', response: await toResponse(record, false) };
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

    updateFeed: async ({ actorId, feedId, request }) => {
      const record = await findVisible(actorId, feedId);
      if (record === null) return { kind: 'not-found' };
      if (record.ownerId !== actorId) return { kind: 'forbidden' };

      let definition: StoredFeedDefinition | undefined;
      if (request.definition !== undefined) {
        const resolved = await resolveDefinition(request.definition);
        if (!resolved.ok) return { kind: 'validation-error', details: resolved.details };
        definition = resolved.value;
      }
      const patch: FeedUpdateInput = {
        ...(request.name !== undefined ? { name: request.name } : {}),
        ...(request.description !== undefined ? { description: request.description } : {}),
        ...(request.visibility !== undefined ? { visibility: request.visibility } : {}),
        ...(definition !== undefined ? { definition } : {}),
      };
      if (Object.keys(patch).length === 0) return { kind: 'ok', response: await toResponse(record, true) };
      const updated = await deps.feeds.updateByOwner(feedId, actorId, patch);
      return updated === null ? { kind: 'not-found' } : { kind: 'ok', response: await toResponse(updated, true) };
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

    previewFeed: async ({ actorId, credential, request, now }) => {
      const definition = await resolveDefinition(request.definition);
      if (!definition.ok) return { kind: 'validation-error', details: definition.details };
      const plan = compile(definition.value, actorId, now);
      if (!plan.ok) return { kind: 'validation-error', details: plan.details };
      const positions = decodePositions({ cursor: request.cursor });
      if (!positions.ok) return { kind: 'validation-error', details: positions.details };
      return evaluate({ actorId, credential, plan: plan.value, limit: request.limit, ...positions.value });
    },

    listFeedItems: async ({ actorId, credential, feedId, query, now }) => {
      const record = await findVisible(actorId, feedId);
      if (record === null) return { kind: 'not-found' };
      const definition = parseDefinition(record.definition);
      if (!definition.ok) return { kind: 'validation-error', details: definition.details };
      const plan = compile(definition.value, actorId, now);
      if (!plan.ok) return { kind: 'validation-error', details: plan.details };
      const positions = decodePositions({ cursor: query.cursor, since: query.since });
      if (!positions.ok) return { kind: 'validation-error', details: positions.details };
      return evaluate({ actorId, credential, plan: plan.value, limit: query.limit, ...positions.value });
    },
  };
};
