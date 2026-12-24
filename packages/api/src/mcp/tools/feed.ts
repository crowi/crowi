/**
 * RFC-0027 §10 — feed tools. Each one dispatches to a `/feeds` route, which owns authentication, scopes and
 * validation; nothing here authorizes.
 */
import {
  CreateFeedRequestSchema,
  type Feed,
  FeedItemsRequestSchema,
  type FeedItemsResponse,
  type FeedListResponse,
  FeedPreviewRequestSchema,
  type FeedResponse,
  type FeedSchemaResponse,
  ListFeedsRequestSchema,
  UpdateFeedRequestSchema,
} from '@crowi/api-contract';
import { z } from 'zod';

import type { ApiToolError } from '../dispatch';
import { errorResult, generateNonce, type McpToolResult, okResult, wrapUntrusted } from '../result';
import type { ToolDescriptor } from '../server';

/** What the tools that take or evaluate a definition say about a `text` condition. */
const KEYWORD_EVALUATION =
  'A `text` condition takes one keyword, in `match` only, and keeps the newest-first order. A search engine may show a saved or renamed page only after its index lag. A response may hold few or no items and still carry `nextCursor`; follow it. A 503 means the pages could not be read, not that none matched: try again.';

const WORKSPACE_DISCLOSURE =
  'A `workspace` feed is shared: its name, description, and the path values, keyword and usernames in its definition are visible to every active user, whatever pages they can read. Role names are visible only to readers who can select those roles; other role entries are hidden and their conditions may be only partially evaluated. Each reader sees only pages they can read, and may infer role membership from the authors of matching pages. Read crowi_describe_feed_schema first to see whether role conditions are available. Use `private` (the default) unless the user wants to share the feed.';

/** `degraded` clauses are server-built dot paths (`match.2.roles`), so they stay outside the fence. */
const degradedLine = (degraded: { clauses: string[] } | undefined): string[] => (degraded ? [`degraded clauses: ${degraded.clauses.join(', ')}`] : []);

const summaryLines = (summary: Pick<Feed, 'id' | 'name' | 'description' | 'owner' | 'visibility'>, fence: (value: string) => string): string[] => [
  `id: ${summary.id}`,
  `visibility: ${summary.visibility}`,
  `name: ${fence(summary.name)}`,
  ...(summary.description === null ? [] : [`description: ${fence(summary.description)}`]),
  `owner: ${fence(summary.owner.username)}`,
];

/** One nonce per response, shared by every fenced string in it. */
const makeFence = () => {
  const nonce = generateNonce();
  return (value: string) => wrapUntrusted(value, nonce);
};

/** Role names are user strings, so the whole schema is fenced; the server's fixed sentences are repeated outside it. */
export const mapFeedSchemaResult = (body: unknown): McpToolResult => {
  const { conditions, visibility } = body as Partial<FeedSchemaResponse>;
  const roles = conditions?.find((condition) => condition.field === 'author.roles');
  const text = conditions?.find((condition) => condition.field === 'text');
  const lag = text?.indexLagMs ? ` (a saved page may take ${text.indexLagMs} ms to show up)` : '';
  const lines = [
    ...(roles ? [`author.roles: ${roles.available ? 'available' : `unavailable. ${roles.unavailableReason}`}`] : []),
    ...(text ? [`text: ${text.available ? `available${lag}` : `unavailable. ${text.unavailableReason}`}`] : []),
    ...(visibility ? [`disclosure: ${visibility.disclosure}`] : []),
    makeFence()(JSON.stringify(body, null, 2)),
  ];
  return okResult(lines.join('\n'), { schema: body, trust: 'untrusted' });
};

export const mapFeedResult = (body: unknown): McpToolResult => {
  const { feed, notice } = body as FeedResponse;
  const fence = makeFence();
  const lines = [
    ...summaryLines(feed, fence),
    `createdAt: ${feed.createdAt}`,
    `updatedAt: ${feed.updatedAt}`,
    `definition: ${fence(JSON.stringify(feed.definition))}`,
    ...degradedLine(feed.degraded),
    ...(notice ? [`notice: ${notice}`] : []),
  ];
  return okResult(lines.join('\n'), { ...(body as Record<string, unknown>), trust: 'untrusted' });
};

export const mapFeedListResult = (body: unknown): McpToolResult => {
  const { feeds, nextCursor } = body as FeedListResponse;
  const fence = makeFence();
  const lines = [
    feeds.length ? `${feeds.length} feed(s):` : 'No feeds.',
    ...feeds.map((feed) => `- ${summaryLines(feed, fence).join('\n')}`),
    ...(nextCursor ? [`nextCursor: ${nextCursor}`] : []),
  ];
  return okResult(lines.join('\n'), { ...(body as Record<string, unknown>), trust: 'untrusted' });
};

/** `creator` / `lastUpdateUser` carry a username only when the route populated them. */
const usernameOf = (user: unknown): string | undefined => {
  const username = (user as { username?: unknown } | null | undefined)?.username;
  return typeof username === 'string' ? username : undefined;
};

export const mapFeedItemsResult = (body: unknown): McpToolResult => {
  const { items, nextCursor, newestCursor, degraded } = body as FeedItemsResponse;
  const fence = makeFence();
  const blocks = items.map((item) => {
    const row = item as { _id?: unknown; path?: unknown; updatedAt?: unknown; creator?: unknown; lastUpdateUser?: unknown };
    const creator = usernameOf(row.creator);
    const lastUpdater = usernameOf(row.lastUpdateUser);
    return [
      `- _id: ${String(row._id)}`,
      `path: ${fence(String(row.path))}`,
      ...(creator === undefined ? [] : [`creator: ${fence(creator)}`]),
      ...(lastUpdater === undefined ? [] : [`lastUpdateUser: ${fence(lastUpdater)}`]),
      ...(typeof row.updatedAt === 'string' ? [`updatedAt: ${row.updatedAt}`] : []),
    ].join('\n');
  });
  const lines = [
    items.length ? `${items.length} item(s):` : 'No matching pages.',
    ...blocks,
    ...(nextCursor ? [`nextCursor: ${nextCursor}`] : []),
    ...(newestCursor ? [`newestCursor: ${newestCursor}`] : []),
    ...degradedLine(degraded),
  ];
  return okResult(lines.join('\n'), { ...(body as Record<string, unknown>), trust: 'untrusted' });
};

export const mapFeedDeleteResult = (body: unknown, args: Record<string, unknown>): McpToolResult => {
  const id = String(args.feed_id);
  return okResult(`Deleted feed ${id}.`, { ...(body as Record<string, unknown>), id });
};

type ErrorEnvelope = {
  error?: {
    code?: string;
    message?: string;
    details?: { fieldErrors?: Record<string, string[]>; formErrors?: string[]; requiredScope?: string; retryAfterSeconds?: number };
  };
};

const appendText = (result: McpToolResult, suffix: string): McpToolResult => ({
  ...result,
  content: [{ type: 'text', text: `${result.content[0].text} ${suffix}` }],
});

export const mapFeedError = (err: ApiToolError): McpToolResult => {
  const { code, message, details } = (err.body as ErrorEnvelope | undefined)?.error ?? {};
  switch (code) {
    case 'VALIDATION_ERROR': {
      // Field lines can quote a submitted username or key name, so they are fenced.
      const fieldLines = [...Object.values(details?.fieldErrors ?? {}).flat(), ...(details?.formErrors ?? [])];
      const block = fieldLines.length ? `\n${wrapUntrusted(fieldLines.join('\n'), generateNonce())}` : '';
      return {
        content: [{ type: 'text', text: `Error (${code}): ${message}${block}` }],
        structuredContent: { status: err.status, error: { code, message, details }, trust: 'untrusted' },
        isError: true,
      };
    }
    case 'INSUFFICIENT_SCOPE':
      return appendText(errorResult(err), `(required scope: ${details?.requiredScope})`);
    case 'RATE_LIMITED':
      return appendText(errorResult(err), `(retry after ${details?.retryAfterSeconds}s)`);
    default:
      return errorResult(err);
  }
};

const FeedIdSchema = z.object({ feed_id: z.string() }).strict();

export const feedTools: ToolDescriptor[] = [
  {
    name: 'crowi_describe_feed_schema',
    description:
      'Describe the feed definition grammar: conditions and whether each is available on this server (`text`, the keyword condition, depends on the search driver: the default one matches the path or current body literally and case-insensitively, a search engine reads its own search syntax), limits, visibility and how `since` polling works. `roles` lists the roles you can name in an `author` condition; when you pick from it, send `expectedRoleIds` (the ids, in the same order) with `roles`. Role conditions need page access policies. A token without `roles:read` (every external connector) lists only your own roles, so a role condition saved on the Web may be hidden and reported as `degraded`. Read this first, before writing a definition.',
    method: 'GET',
    path: '/feeds/schema',
    schema: {},
    kind: 'query',
    scope: 'feeds:read',
    resultMapper: mapFeedSchemaResult,
    errorMapper: mapFeedError,
  },
  {
    name: 'crowi_preview_feed',
    description: `Evaluate a feed definition without saving it, returning the pages you may read. Saves nothing. Use it to check a definition before crowi_create_feed. It takes no \`since\`; use crowi_read_feed to poll a saved feed. ${KEYWORD_EVALUATION}`,
    method: 'POST',
    path: '/feeds/preview',
    schema: FeedPreviewRequestSchema,
    kind: 'body',
    scope: 'feeds:read pages:read',
    resultMapper: mapFeedItemsResult,
    errorMapper: mapFeedError,
  },
  {
    name: 'crowi_create_feed',
    description: `Save a feed definition. A definition with a \`text\` condition is refused when this server cannot evaluate it. ${WORKSPACE_DISCLOSURE}`,
    method: 'POST',
    path: '/feeds',
    schema: CreateFeedRequestSchema,
    kind: 'body',
    scope: 'feeds:write',
    resultMapper: mapFeedResult,
    errorMapper: mapFeedError,
  },
  {
    name: 'crowi_update_feed',
    description: `Change a feed you own. Omitted fields stay as they are, \`description: null\` removes it, and a given \`definition\` replaces the whole one, including conditions hidden from you. A new definition with a \`text\` condition is refused when this server cannot evaluate it. Without \`visibility\` a shared feed stays shared, so what you add is shown to everyone at once. ${WORKSPACE_DISCLOSURE}`,
    method: 'PATCH',
    path: '/feeds/{feed_id}',
    schema: UpdateFeedRequestSchema.extend({ feed_id: z.string() }).strict(),
    kind: 'body',
    scope: 'feeds:write',
    resultMapper: mapFeedResult,
    errorMapper: mapFeedError,
  },
  {
    name: 'crowi_delete_feed',
    description: 'Delete a feed you own.',
    method: 'DELETE',
    path: '/feeds/{feed_id}',
    schema: FeedIdSchema,
    kind: 'body',
    scope: 'feeds:write',
    resultMapper: mapFeedDeleteResult,
    errorMapper: mapFeedError,
  },
  {
    name: 'crowi_list_feeds',
    description: 'List feeds: your own (`scope: mine`), workspace feeds shared by others (`shared`) or both (`all`, the default).',
    method: 'GET',
    path: '/feeds',
    schema: ListFeedsRequestSchema.shape,
    kind: 'query',
    scope: 'feeds:read',
    resultMapper: mapFeedListResult,
    errorMapper: mapFeedError,
  },
  {
    name: 'crowi_get_feed',
    description: 'Get one feed with its definition. `degraded` lists clauses that cannot be evaluated.',
    method: 'GET',
    path: '/feeds/{feed_id}',
    schema: FeedIdSchema,
    kind: 'query',
    scope: 'feeds:read',
    resultMapper: mapFeedResult,
    errorMapper: mapFeedError,
  },
  {
    name: 'crowi_read_feed',
    description:
      'Evaluate a saved feed and return the pages you may read, newest first. To poll, keep the `newestCursor` of the first page, follow `nextCursor` with the same `since` until it is absent, then use the kept value as the next `since`. ' +
      KEYWORD_EVALUATION,
    method: 'GET',
    path: '/feeds/{feed_id}/items',
    schema: FeedItemsRequestSchema.extend({ feed_id: z.string() }).strict(),
    kind: 'query',
    scope: 'feeds:read pages:read',
    resultMapper: mapFeedItemsResult,
    errorMapper: mapFeedError,
  },
];
