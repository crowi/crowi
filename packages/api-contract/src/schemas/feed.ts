import { z } from '@hono/zod-openapi';

import { hasControlCharacter, withoutControlCharacters } from '../util/control-chars';
import { ApiErrorSchema, ServiceUnavailableErrorSchema, ValidationErrorSchema } from './common';
import { PageListRowWithCallerAccessSchema } from './page';
import { SearchPageTypeSchema } from './search';
import { DeletedUserMarkerSchema } from './user-public';
import { FEED_READ_LIMITS } from './feed-read-limits';
import { FeedNotificationTimingSchema } from './feed-notification';

/**
 * RFC-0027 — customized feeds: definition grammar, caps, cursor and request / response shapes.
 *
 * Whether `text` can be used depends on the active search driver, and whether `author.roles` can be used on the wiki's
 * authorization mode; only the server knows either.
 */

export const FEED_SCHEMA_VERSION = 1;

export const FEED_LIMITS = {
  maxConditions: 20,
  maxValuesPerCondition: 50,
  maxPathValueLength: 512,
  maxPathSegments: 12,
  maxDepth: 32,
  maxWithinDays: 3650,
  maxNameLength: 100,
  maxDescriptionLength: 500,
  maxDefinitionBytes: 16 * 1024,
  maxTextQueryLength: 200,
  maxFeedsPerOwner: 50,
  /** The most users and roles together a restricted feed can be shared with. */
  maxAudience: 50,
  maxLimit: 100,
  maxCursorLength: 128,
  /** The most pages a preview counts. */
  maxCount: 100,
} as const;

export const FEED_DEFAULT_LIMIT = 50;

/** Version tag of the cursor payload `f1|<epoch ms|u>|<24 hex>`, base64url without padding. */
export const FEED_CURSOR_PREFIX = 'f1';

export const FeedVisibilitySchema = z.enum(['private', 'restricted', 'workspace']);
export type FeedVisibility = z.infer<typeof FeedVisibilitySchema>;

export const FeedCursorSchema = z
  .string()
  .min(1)
  .max(FEED_LIMITS.maxCursorLength)
  .regex(/^[A-Za-z0-9_-]+$/)
  .describe(
    'Opaque base64url cursor. It is a position, not a filter: it is not signed, not bound to a feed definition and never expires, ' +
      'and it grants no extra access. Used as `since` it is a timestamp watermark, not a complete change log: a permission, path or role membership change ' +
      "makes pages appear or disappear without producing a new item (no backfill), a move that keeps a page's updatedAt is invisible to it, " +
      'and there are no removal events. To poll, follow nextCursor with the same since until it is absent, then store newestCursor.',
  );
export type FeedCursor = z.infer<typeof FeedCursorSchema>;

/**
 * Structural check of a path value: leading `/`, no empty segment (one trailing `/` is fine), at most
 * `FEED_LIMITS.maxPathSegments` segments, no control characters. A segment that is exactly `*` passes; whether `*` is
 * allowed at all depends on the operator, which `FeedPathConditionSchema` decides.
 */
export function isWellFormedFeedPath(value: string): boolean {
  if (!value.startsWith('/') || hasControlCharacter(value)) return false;
  const body = value.slice(1).replace(/\/$/, '');
  if (body === '') return value === '/';
  const segments = body.split('/');
  return segments.length <= FEED_LIMITS.maxPathSegments && segments.every((segment) => segment !== '');
}

const FeedPathValueSchema = withoutControlCharacters(z.string().min(1).max(FEED_LIMITS.maxPathValueLength)).refine(
  isWellFormedFeedPath,
  `must start with "/", contain no empty segment and have at most ${FEED_LIMITS.maxPathSegments} segments`,
);

const FeedUsernameRefSchema = withoutControlCharacters(z.string().min(1).max(64));
// An existing Role keeps whatever display name it was stored with; the definition byte cap bounds the total.
const FeedRoleNameSchema = z.string().min(1).max(FEED_LIMITS.maxDefinitionBytes);

const FeedRoleIdSchema = z.string().regex(/^[0-9a-f]{24}$/);

export const FeedPathOpSchema = z.enum(['prefix', 'glob', 'exact']);
export type FeedPathOp = z.infer<typeof FeedPathOpSchema>;

export const FeedPathConditionSchema = z
  .object({
    field: z.literal('path'),
    op: FeedPathOpSchema,
    values: z.array(FeedPathValueSchema).min(1).max(FEED_LIMITS.maxValuesPerCondition),
  })
  .strict()
  .superRefine((condition, ctx) => {
    condition.values.forEach((value, i) => {
      const allowed = condition.op === 'glob' ? value.split('/').every((segment) => segment === '*' || !segment.includes('*')) : !value.includes('*');
      if (!allowed) {
        ctx.addIssue({ code: 'custom', path: ['values', i], message: '"*" is only allowed as a whole segment of a glob value' });
      }
    });
  });
export type FeedPathCondition = z.infer<typeof FeedPathConditionSchema>;

export const FeedDepthConditionSchema = z
  .object({
    field: z.literal('depth'),
    min: z.number().int().min(0).max(FEED_LIMITS.maxDepth).optional(),
    max: z.number().int().min(0).max(FEED_LIMITS.maxDepth).optional(),
  })
  .strict()
  .superRefine((condition, ctx) => {
    if (condition.max === undefined && (condition.min ?? 0) < 1) {
      ctx.addIssue({ code: 'custom', path: [], message: 'depth needs max, or min of at least 1' });
    }
    if (condition.min !== undefined && condition.max !== undefined && condition.min > condition.max) {
      ctx.addIssue({ code: 'custom', path: ['max'], message: 'max must not be smaller than min' });
    }
  });
export type FeedDepthCondition = z.infer<typeof FeedDepthConditionSchema>;

const WITHIN_PATTERN = /^(?:[1-9][0-9]{0,3})[hdw]$/;

const FeedWithinSchema = z
  .object({
    within: z
      .string()
      .regex(WITHIN_PATTERN, 'must be a positive number followed by h, d or w')
      .refine((value) => Number(value.slice(0, -1)) <= FEED_LIMITS.maxWithinDays, `must be at most ${FEED_LIMITS.maxWithinDays}`),
  })
  .strict();

export const FeedTimeConditionSchema = z
  .object({
    field: z.enum(['createdAt', 'updatedAt']),
    after: z
      .union([z.string().datetime({ offset: true }), FeedWithinSchema])
      .optional()
      .describe('Lower bound, inclusive: a page whose field equals this instant matches (within includes the exact instant now - duration).'),
    before: z.string().datetime({ offset: true }).optional().describe('Upper bound, inclusive: a page whose field equals this instant matches.'),
  })
  .strict()
  .superRefine((condition, ctx) => {
    if (condition.after === undefined && condition.before === undefined) {
      ctx.addIssue({ code: 'custom', path: [], message: 'needs after or before' });
    }
    if (typeof condition.after === 'string' && condition.before !== undefined && Date.parse(condition.after) >= Date.parse(condition.before)) {
      ctx.addIssue({ code: 'custom', path: ['after'], message: 'after must be earlier than before' });
    }
  });
export type FeedTimeCondition = z.infer<typeof FeedTimeConditionSchema>;

export const FeedTypeConditionSchema = z
  .object({
    field: z.literal('type'),
    in: z.array(SearchPageTypeSchema).min(1).max(3),
  })
  .strict();
export type FeedTypeCondition = z.infer<typeof FeedTypeConditionSchema>;

export const FeedTextConditionSchema = z
  .object({
    field: z.literal('text'),
    query: withoutControlCharacters(z.string()).trim().min(1).max(FEED_LIMITS.maxTextQueryLength),
  })
  .strict();
export type FeedTextCondition = z.infer<typeof FeedTextConditionSchema>;

const REQUIRES_SELECTOR = 'needs at least one selector';

// The request and response grammars differ in how users and roles are referenced, and only a request may carry `expectedRoleIds`.
function userConditionSchemas<U extends z.ZodType, R extends z.ZodType, A extends z.ZodRawShape>(userRef: U, roleRef: R, authorExtras: A) {
  const users = z.array(userRef).min(1).max(FEED_LIMITS.maxValuesPerCondition).optional();
  const viewer = z.literal(true).optional();
  const author = z
    .object({
      field: z.literal('author'),
      users,
      viewer,
      roles: z.array(roleRef).min(1).max(FEED_LIMITS.maxValuesPerCondition).optional(),
      ...authorExtras,
    })
    .strict()
    .superRefine((condition, ctx) => {
      const { users: chosen, viewer: self, roles } = condition as { users?: unknown; viewer?: unknown; roles?: unknown };
      if (chosen === undefined && self === undefined && roles === undefined) {
        ctx.addIssue({ code: 'custom', path: [], message: REQUIRES_SELECTOR });
      }
    });
  const lastUpdater = z
    .object({ field: z.literal('lastUpdater'), users, viewer })
    .strict()
    .superRefine((condition, ctx) => {
      if (condition.users === undefined && condition.viewer === undefined) {
        ctx.addIssue({ code: 'custom', path: [], message: REQUIRES_SELECTOR });
      }
    });
  return { author, lastUpdater };
}

const requestUserConditions = userConditionSchemas(FeedUsernameRefSchema, FeedRoleNameSchema, {
  expectedRoleIds: z
    .array(FeedRoleIdSchema)
    .min(1)
    .max(FEED_LIMITS.maxValuesPerCondition)
    .optional()
    .describe(
      'Request only. The id of each entry of `roles`, in the same order, as picked from the schema roles. The request is refused when a name no longer resolves to that id.',
    ),
});

export const FeedAuthorConditionSchema = requestUserConditions.author.superRefine((condition, ctx) => {
  if (condition.expectedRoleIds !== undefined && condition.expectedRoleIds.length !== condition.roles?.length) {
    ctx.addIssue({ code: 'custom', path: ['expectedRoleIds'], message: 'needs one id for each entry of roles' });
  }
});
export type FeedAuthorCondition = z.infer<typeof FeedAuthorConditionSchema>;
export const FeedLastUpdaterConditionSchema = requestUserConditions.lastUpdater;
export type FeedLastUpdaterCondition = z.infer<typeof FeedLastUpdaterConditionSchema>;

export const FeedConditionSchema = z.discriminatedUnion('field', [
  FeedPathConditionSchema,
  FeedDepthConditionSchema,
  FeedAuthorConditionSchema,
  FeedLastUpdaterConditionSchema,
  FeedTimeConditionSchema,
  FeedTypeConditionSchema,
  FeedTextConditionSchema,
]);
export type FeedCondition = z.infer<typeof FeedConditionSchema>;

export const FeedSortSchema = z.object({ by: z.literal('updatedAt'), dir: z.literal('desc') }).strict();
export type FeedSort = z.infer<typeof FeedSortSchema>;

export const FeedDefinitionSchema = z
  .object({
    schemaVersion: z.literal(FEED_SCHEMA_VERSION),
    match: z.array(FeedConditionSchema).min(1),
    exclude: z.array(FeedConditionSchema).min(1).optional(),
    sort: FeedSortSchema,
  })
  .strict()
  .superRefine((definition, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const clauses = [
      ...definition.match.map((condition, i) => ({ condition, path: ['match', i] })),
      ...(definition.exclude ?? []).map((condition, i) => ({ condition, path: ['exclude', i] })),
    ];

    for (const { condition, path } of clauses) {
      if (condition.field === 'text' && path[0] === 'exclude') issue([...path, 'field'], 'text may appear only in match');
    }
    for (const { path } of clauses.filter(({ condition, path }) => condition.field === 'text' && path[0] === 'match').slice(1)) {
      issue([...path, 'field'], 'text may appear at most once');
    }
    if (clauses.length > FEED_LIMITS.maxConditions) {
      issue([], `at most ${FEED_LIMITS.maxConditions} conditions across match and exclude`);
    }
    if (new TextEncoder().encode(JSON.stringify(definition)).length > FEED_LIMITS.maxDefinitionBytes) {
      issue([], `must be at most ${FEED_LIMITS.maxDefinitionBytes} bytes when serialized`);
    }
  });
export type FeedDefinition = z.infer<typeof FeedDefinitionSchema>;

export const FeedNameSchema = withoutControlCharacters(z.string().min(1).max(FEED_LIMITS.maxNameLength)).refine(
  (value) => value.trim() !== '',
  'must not be blank',
);
export type FeedName = z.infer<typeof FeedNameSchema>;

export const FeedDescriptionSchema = withoutControlCharacters(z.string().min(1).max(FEED_LIMITS.maxDescriptionLength));
export type FeedDescription = z.infer<typeof FeedDescriptionSchema>;

/** A user as a feed shows it. No email: a workspace feed is visible to every active user. */
export const FeedUserRefSchema = z.object({
  id: z.string(),
  username: z.string(),
  name: z.string(),
  deleted: DeletedUserMarkerSchema,
});
export type FeedUserRef = z.infer<typeof FeedUserRefSchema>;

/** A role the reader cannot select (or that no longer exists) carries no id and no name. */
export const FeedRoleRefSchema = z.union([z.object({ id: z.string(), name: z.string() }).strict(), z.object({ hidden: z.literal(true) }).strict()]);
export type FeedRoleRef = z.infer<typeof FeedRoleRefSchema>;

/** Who a restricted feed is shared with. Returned to the owner only. */
export const FeedAudienceSchema = z.object({ users: z.array(FeedUserRefSchema), roles: z.array(FeedRoleRefSchema) }).strict();
export type FeedAudience = z.infer<typeof FeedAudienceSchema>;

export const FeedOwnerSchema = FeedUserRefSchema;
export type FeedOwner = z.infer<typeof FeedOwnerSchema>;

const responseUserConditions = userConditionSchemas(FeedUserRefSchema, FeedRoleRefSchema, {});

const FeedResponseConditionSchema = z.discriminatedUnion('field', [
  FeedPathConditionSchema,
  FeedDepthConditionSchema,
  responseUserConditions.author,
  responseUserConditions.lastUpdater,
  FeedTimeConditionSchema,
  FeedTypeConditionSchema,
  FeedTextConditionSchema,
]);

/** A stored definition as returned: users and roles are resolved to id plus current name. */
export const FeedResponseDefinitionSchema = z
  .object({
    schemaVersion: z.literal(FEED_SCHEMA_VERSION),
    match: z.array(FeedResponseConditionSchema).min(1),
    exclude: z.array(FeedResponseConditionSchema).min(1).optional(),
    sort: FeedSortSchema,
  })
  .strict();
export type FeedResponseDefinition = z.infer<typeof FeedResponseDefinitionSchema>;

/**
 * Clauses that could not be evaluated, as dot and index paths such as `match.2.roles`. `roleConditionsUnavailable` is set
 * when the wiki's authorization mode cannot evaluate role conditions at all.
 */
export const FeedDegradedSchema = z.object({ clauses: z.array(z.string()), roleConditionsUnavailable: z.literal(true).optional() });
export type FeedDegraded = z.infer<typeof FeedDegradedSchema>;

/** The Slack digest of a feed, when it is on. */
export const FeedSummarySlackSchema = z
  .object({
    /** Null for someone other than the owner when the channel is private. */
    channelName: z.string().nullable(),
    channelPrivate: z.boolean().optional(),
    timing: FeedNotificationTimingSchema,
    timeOfDay: z.string(),
  })
  .strict();
export type FeedSummarySlack = z.infer<typeof FeedSummarySlackSchema>;

export const FeedSummarySchema = z.object({
  id: z.string(),
  owner: FeedOwnerSchema,
  name: z.string(),
  description: z.string().nullable(),
  visibility: FeedVisibilitySchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  slack: FeedSummarySlackSchema.nullable().optional(),
});
export type FeedSummary = z.infer<typeof FeedSummarySchema>;

export const FeedSchema = FeedSummarySchema.extend({
  version: z.number().int().min(0).describe('Counts the updates of the feed. Send it back on an update to be refused when the feed has changed since.'),
  definition: FeedResponseDefinitionSchema,
  degraded: FeedDegradedSchema.optional(),
  audience: FeedAudienceSchema.optional().describe('Present on a restricted feed only in the response to its owner.'),
});
export type Feed = z.infer<typeof FeedSchema>;

export const FeedResponseSchema = z.object({
  feed: FeedSchema,
  notice: z.string().optional(),
});
export type FeedResponse = z.infer<typeof FeedResponseSchema>;

export const FeedListResponseSchema = z.object({
  feeds: z.array(FeedSummarySchema),
  nextCursor: FeedCursorSchema.optional(),
});
export type FeedListResponse = z.infer<typeof FeedListResponseSchema>;

/** The users and roles a restricted feed is shared with, by name. */
export const FeedAudienceRequestSchema = z
  .object({
    users: z.array(FeedUsernameRefSchema),
    roles: z.array(FeedRoleNameSchema),
    expectedRoleIds: z
      .array(FeedRoleIdSchema)
      .min(1)
      .optional()
      .describe('The id of each entry of `roles`, in the same order. The request is refused when a name no longer resolves to that id.'),
  })
  .strict()
  .superRefine((audience, ctx) => {
    if (audience.users.length + audience.roles.length > FEED_LIMITS.maxAudience) {
      ctx.addIssue({ code: 'custom', path: [], message: `at most ${FEED_LIMITS.maxAudience} users and roles together` });
    }
    if (audience.expectedRoleIds !== undefined && audience.expectedRoleIds.length !== audience.roles.length) {
      ctx.addIssue({ code: 'custom', path: ['expectedRoleIds'], message: 'needs one id for each entry of roles' });
    }
  });
export type FeedAudienceRequest = z.infer<typeof FeedAudienceRequestSchema>;

export const CreateFeedRequestSchema = z
  .object({
    name: FeedNameSchema,
    description: FeedDescriptionSchema.optional(),
    visibility: FeedVisibilitySchema.default('private'),
    definition: FeedDefinitionSchema,
    audience: FeedAudienceRequestSchema.optional().describe('Only with `visibility: "restricted"`, which needs at least one user or role.'),
  })
  .strict();
export type CreateFeedRequest = z.infer<typeof CreateFeedRequestSchema>;

/** An omitted field is left as it is; `description: null` removes it; a given `definition` or `audience` replaces the whole one. */
export const UpdateFeedRequestSchema = z
  .object({
    name: FeedNameSchema.optional(),
    description: FeedDescriptionSchema.nullable().optional(),
    visibility: FeedVisibilitySchema.optional(),
    definition: FeedDefinitionSchema.optional(),
    audience: FeedAudienceRequestSchema.optional().describe('Only for a restricted feed. Leaving `restricted` empties the audience.'),
    version: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'The `version` of the feed the caller read. When given, an update of a feed that has another version is refused with 409 and changes nothing. ' +
          'When omitted, the update applies over whatever is stored.',
      ),
  })
  .strict();
export type UpdateFeedRequest = z.infer<typeof UpdateFeedRequestSchema>;

export { FEED_READ_LIMITS };

const queryLimit = z.coerce.number().int().min(1).max(FEED_LIMITS.maxLimit).default(FEED_DEFAULT_LIMIT);

export const ListFeedsRequestSchema = z.object({
  scope: z.enum(['mine', 'shared', 'all']).default('all'),
  limit: queryLimit,
  cursor: FeedCursorSchema.optional(),
});
export type ListFeedsRequest = z.infer<typeof ListFeedsRequestSchema>;

export const FeedItemsRequestSchema = z.object({
  limit: queryLimit,
  cursor: FeedCursorSchema.optional(),
  since: FeedCursorSchema.optional().describe(
    'Only items strictly newer than this cursor position (a timestamp watermark, not a complete change log). ' +
      'A permission change, a path change or a role membership change makes pages appear or disappear from the feed without producing a new item (no backfill); ' +
      "a move that keeps a page's updatedAt is invisible to since; there are no removal events. " +
      'To poll: follow nextCursor with the same since until it is absent, then store newestCursor as the next since.',
  ),
  unread: z
    .preprocess((value) => value === true || value === 'true' || value === '1', z.boolean())
    .default(false)
    .describe('Only the pages the caller has not read. Following nextCursor misses none; a response may hold few or no items and still carry it.'),
});
export type FeedItemsRequest = z.infer<typeof FeedItemsRequestSchema>;

export const FeedItemReadStateSchema = z.object({
  unread: z.boolean(),
  lastReadRevisionId: z.string().nullable().describe('The revision the caller read last, or null when they never read it or marked it unread.'),
  readAt: z.string().datetime().nullable(),
});
export type FeedItemReadState = z.infer<typeof FeedItemReadStateSchema>;

/** The longest excerpt of a feed item, in graphemes, including a trailing `…`. */
export const FEED_EXCERPT_MAX_CHARS = 120;

/** `read` is absent where no read state is reported (a preview). */
export const FeedItemSchema = PageListRowWithCallerAccessSchema.extend({
  read: FeedItemReadStateSchema.optional(),
  excerpt: z.string().optional().describe('A short plain-text opening of the page. Absent when none can be made.'),
});
export type FeedItem = z.infer<typeof FeedItemSchema>;

export const FeedItemsResponseSchema = z.object({
  items: z.array(FeedItemSchema),
  nextCursor: FeedCursorSchema.optional(),
  newestCursor: FeedCursorSchema.optional(),
  degraded: FeedDegradedSchema.optional(),
});
export type FeedItemsResponse = z.infer<typeof FeedItemsResponseSchema>;

export const FeedPreviewCountSchema = z
  .object({
    value: z.number().int().min(0).max(FEED_LIMITS.maxCount),
    capped: z.boolean().describe('True means at least `value` pages match; the exact number is not known.'),
  })
  .strict();
export type FeedPreviewCount = z.infer<typeof FeedPreviewCountSchema>;

export const FeedPreviewResponseSchema = FeedItemsResponseSchema.extend({
  count: FeedPreviewCountSchema.optional().describe(
    'How many pages the definition selects for this reader. Only on a request without `cursor`, and absent when they could not be counted.',
  ),
});
export type FeedPreviewResponse = z.infer<typeof FeedPreviewResponseSchema>;

export const FeedVersionConflictErrorSchema = z
  .object({
    error: z
      .object({
        code: z.literal('FEED_VERSION_CONFLICT'),
        message: z.string(),
        details: z.object({ feed: FeedSchema }).strict(),
      })
      .strict(),
  })
  .strict();
export type FeedVersionConflictError = z.infer<typeof FeedVersionConflictErrorSchema>;

export const FeedPreviewRequestSchema = z
  .object({
    definition: FeedDefinitionSchema,
    limit: z.number().int().min(1).max(FEED_LIMITS.maxLimit).default(FEED_DEFAULT_LIMIT),
    cursor: FeedCursorSchema.optional(),
  })
  .strict();
export type FeedPreviewRequest = z.infer<typeof FeedPreviewRequestSchema>;

export const FeedReadRequestSchema = z
  .object({
    page_ids: z.array(z.string()).min(1).max(FEED_READ_LIMITS.maxPageIdsPerRequest),
    revision_ids: z
      .record(z.string(), z.string())
      .optional()
      .describe('The revision the caller read, per page id of `page_ids`. A page whose current revision differs is not marked.'),
  })
  .strict()
  .refine(({ page_ids, revision_ids }) => Object.keys(revision_ids ?? {}).every((pageId) => page_ids.includes(pageId)), {
    message: 'Every key of revision_ids must be one of page_ids',
    path: ['revision_ids'],
  });
export type FeedReadRequest = z.infer<typeof FeedReadRequestSchema>;

export const FeedReadResponseSchema = z.object({
  results: z.array(
    z.object({
      pageId: z.string(),
      marked: z.boolean(),
      updated: z.boolean().optional().describe('True when the page was left unmarked because it was updated after the revision in `revision_ids`.'),
    }),
  ),
});
export type FeedReadResponse = z.infer<typeof FeedReadResponseSchema>;

export const FeedReadAllRequestSchema = z.object({ cursor: FeedCursorSchema.optional() }).strict();
export type FeedReadAllRequest = z.infer<typeof FeedReadAllRequestSchema>;

/** The state a page had before "mark all read", as undo takes it back. */
export const FeedReadAllChangeSchema = z
  .object({
    pageId: z.string(),
    previousRevisionId: z
      .string()
      .regex(/^[0-9a-f]{24}$/)
      .nullable(),
    previousReadAt: z.string().datetime().nullable(),
  })
  .refine((change) => (change.previousRevisionId === null) === (change.previousReadAt === null), {
    message: 'previousRevisionId and previousReadAt must both be null or both be set',
  });
export type FeedReadAllChange = z.infer<typeof FeedReadAllChangeSchema>;

export const FeedReadAllResponseSchema = z.object({
  changes: z.array(FeedReadAllChangeSchema),
  count: z.number().int().min(0),
  truncated: z.boolean().describe('The scan stopped before the end of the feed: more unread pages may remain.'),
  nextCursor: FeedCursorSchema.optional().describe('Send back as `cursor` to continue from where the scan stopped.'),
});
export type FeedReadAllResponse = z.infer<typeof FeedReadAllResponseSchema>;

export const FeedReadUndoRequestSchema = z.object({ changes: z.array(FeedReadAllChangeSchema).min(1).max(FEED_READ_LIMITS.maxCount) }).strict();
export type FeedReadUndoRequest = z.infer<typeof FeedReadUndoRequestSchema>;

export const FeedReadUndoResponseSchema = z.object({ restored: z.number().int().min(0) });
export type FeedReadUndoResponse = z.infer<typeof FeedReadUndoResponseSchema>;

export const FeedLatestPageSchema = z.object({
  path: z.string(),
  title: z.string(),
  updatedBy: FeedUserRefSchema.nullable(),
  updatedAt: z.string(),
});
export type FeedLatestPage = z.infer<typeof FeedLatestPageSchema>;

export const FeedUnreadCountSchema = z.object({
  feedId: z.string(),
  count: z.number().int().min(0).max(FEED_READ_LIMITS.maxCount),
  truncated: z.boolean().describe('The count is a lower bound.'),
  latest: FeedLatestPageSchema.nullable()
    .optional()
    .describe('The newest page of the feed the caller can read. Null when no page matches, absent when it could not be determined.'),
});
export type FeedUnreadCount = z.infer<typeof FeedUnreadCountSchema>;

export const FeedUnreadCountsResponseSchema = z.object({
  counts: z.array(FeedUnreadCountSchema),
  truncated: z.boolean().describe('Some feeds are missing from `counts`.'),
});
export type FeedUnreadCountsResponse = z.infer<typeof FeedUnreadCountsResponseSchema>;

/** Why a `text` condition cannot be used with the wiki's active search driver. */
export const FeedKeywordUnavailableCodeSchema = z.enum(['unsupported', 'rebuild-required', 'not-configured', 'unreachable']);
export type FeedKeywordUnavailableCode = z.infer<typeof FeedKeywordUnavailableCodeSchema>;

export const FeedSchemaConditionDocSchema = z
  .object({
    field: z.enum(['path', 'depth', 'author', 'author.roles', 'lastUpdater', 'createdAt', 'updatedAt', 'type', 'text']),
    available: z.boolean(),
    unavailableReason: z.string().optional(),
    unavailableCode: FeedKeywordUnavailableCodeSchema.optional().describe('Set on an unavailable `text` condition.'),
    indexLagMs: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Set on an available `text` condition: how long a saved page may take to show up in a keyword feed.'),
  })
  .strict()
  .superRefine((doc, ctx) => {
    if (!doc.available && !doc.unavailableReason) {
      ctx.addIssue({ code: 'custom', path: ['unavailableReason'], message: 'is required when the condition is not available' });
    }
  });
export type FeedSchemaConditionDoc = z.infer<typeof FeedSchemaConditionDocSchema>;

export const FeedSchemaResponseSchema = z
  .object({
    schemaVersion: z.literal(FEED_SCHEMA_VERSION),
    description: z
      .string()
      .describe(
        'Short prose on how feeds work. It states that `since` is a timestamp watermark and not a complete change log, ' +
          'and the poll procedure: follow nextCursor with the same since until it is absent, then store newestCursor as the next since.',
      ),
    sort: FeedSortSchema,
    limits: z.object({
      maxConditions: z.number().int(),
      maxValuesPerCondition: z.number().int(),
      maxPathValueLength: z.number().int(),
      maxPathSegments: z.number().int(),
      maxDepth: z.number().int(),
      maxWithinDays: z.number().int(),
      maxNameLength: z.number().int(),
      maxDescriptionLength: z.number().int(),
      maxDefinitionBytes: z.number().int(),
      maxTextQueryLength: z.number().int(),
      maxFeedsPerOwner: z.number().int(),
      maxAudience: z.number().int(),
      maxLimit: z.number().int(),
      maxCursorLength: z.number().int(),
      maxCount: z.number().int().describe('The most pages a preview counts.'),
    }),
    withinUnits: z.array(z.enum(['h', 'd', 'w'])),
    visibility: z.object({
      values: z.array(FeedVisibilitySchema),
      default: FeedVisibilitySchema,
      disclosure: z.string(),
    }),
    conditions: z.array(FeedSchemaConditionDocSchema),
    roles: z.array(z.object({ id: z.string(), name: z.string() })),
    createdAtMeaning: z.string(),
  })
  .strict()
  .describe('after and before are inclusive of their boundary.');
export type FeedSchemaResponse = z.infer<typeof FeedSchemaResponseSchema>;

export const FeedRateLimitedErrorSchema = ApiErrorSchema.extend({
  error: z.object({
    code: z.literal('RATE_LIMITED'),
    message: z.string(),
    details: z.object({ retryAfterSeconds: z.number().int().positive() }),
  }),
});
export type FeedRateLimitedError = z.infer<typeof FeedRateLimitedErrorSchema>;

export const FeedValidationErrorSchema = ValidationErrorSchema.extend({
  error: ValidationErrorSchema.shape.error.extend({ keywordUnavailableCode: FeedKeywordUnavailableCodeSchema.optional() }),
});
export type FeedValidationError = z.infer<typeof FeedValidationErrorSchema>;

export const FeedServiceUnavailableErrorSchema = ServiceUnavailableErrorSchema.extend({
  error: ServiceUnavailableErrorSchema.shape.error.extend({ keywordUnavailableCode: FeedKeywordUnavailableCodeSchema.optional() }),
});
export type FeedServiceUnavailableError = z.infer<typeof FeedServiceUnavailableErrorSchema>;

/**
 * `details` for a feed `VALIDATION_ERROR`. `fieldErrors` is keyed by the top-level body / query key only, so each message
 * carries the dot path of the offending clause. Values the caller sent are never added.
 */
export function feedValidationDetails<T>(error: z.ZodError<T>) {
  return error.flatten((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message));
}
