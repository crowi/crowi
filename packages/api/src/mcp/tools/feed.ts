/**
 * RFC-0027 §10 — feed tools. Each one dispatches to a `/feeds` route, which owns authentication, scopes and
 * validation; nothing here authorizes.
 */
import {
  type ChangeSummary,
  changeSummaryLines,
  CreateFeedRequestSchema,
  emptyChangeSummary,
  FEED_DEFAULT_LIMIT,
  FEED_LIMITS,
  FEED_READ_LIMITS,
  FEED_READER_OUTPUT_LIMITS,
  type Feed,
  FeedCursorSchema,
  FeedItemsRequestSchema,
  type FeedItemsResponse,
  type FeedListResponse,
  type FeedNotificationCrowiResponse,
  type FeedNotificationSettingsResponse,
  FeedPreviewRequestSchema,
  type FeedReadAllResponse,
  type FeedReadResponse,
  type FeedResponse,
  type FeedSchemaResponse,
  formatChangeSummary,
  ListFeedsRequestSchema,
  type PageChangeViewResponse,
  type SlackChannelListReason,
  type SlackChannelListResponse,
  type SlackChannelPrivateChannels,
  UpdateFeedRequestSchema,
  UpdateFeedSlackNotificationRequestSchema,
} from '@crowi/api-contract';
import { z } from 'zod';

import { ApiToolError, type Dispatch } from '../dispatch';
import { errorResult, generateNonce, type McpToolResult, okResult, wrapUntrusted } from '../result';
import type { ToolDescriptor } from '../server';

/** What the tools that take or evaluate a definition say about a `text` condition. */
const KEYWORD_EVALUATION =
  'A `text` condition takes one keyword, in `match` only, and keeps the newest-first order. A search engine may show a saved or renamed page only after its index lag. A response may hold few or no items and still carry `nextCursor`; follow it. A 503 means the pages could not be read, not that none matched: try again.';

const WORKSPACE_DISCLOSURE =
  'A `workspace` feed is shared: its name, description, and the path values, keyword and usernames in its definition are visible to every active user, whatever pages they can read. Role names are visible only to readers who can select those roles; other role entries are hidden and their conditions may be only partially evaluated. Each reader sees only pages they can read, and may infer role membership from the authors of matching pages. Read crowi_describe_feed_schema first to see whether role conditions are available. Use `private` (the default) unless the user wants to share the feed.';

const RESTRICTED_DISCLOSURE =
  'A `restricted` feed is shared with the users and roles named in `audience` (`{ users, roles }`, usernames and role names, at least one of them), and everyone who can open it sees the same as for a `workspace` feed: its name, description, and the path values, keyword and usernames in its definition. `audience` is accepted only with `restricted`, replaces the whole saved audience, and is shown only to the owner. Naming yourself is dropped, since the owner always sees the feed.';

const SHARING_DISCLOSURE = `${WORKSPACE_DISCLOSURE} ${RESTRICTED_DISCLOSURE}`;

const NOTIFY_SETTINGS =
  "`notify` (alone, without other fields) changes notifications instead: exactly one of `notify.slack` and `notify.crowi`; changing Slack settings needs the feed owner and `pages:read`. Name the channel; the channel can also be picked in the Web notification settings screen. timeOfDay is read in timeZone, which is UTC until set: pass timeZone (an IANA name, ask the user if unknown) when enabling Slack or changing the time. `pageScope: 'owner_readable'` sends every page the feed owner can read to everyone in the channel, including pages channel members cannot read, and a send cannot be undone: leave it at `everyone` unless the user accepts that. `notify.crowi` is the caller's own Crowi notification and works on any feed you can read, owned or not.";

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
    ...(feed.audience ? [`audience: ${fence(JSON.stringify(feed.audience))}`] : []),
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

type ItemRow = {
  _id?: unknown;
  path?: unknown;
  updatedAt?: unknown;
  creator?: unknown;
  lastUpdateUser?: unknown;
  revision?: { _id?: unknown } | null;
  read?: { unread?: unknown; lastReadRevisionId?: unknown };
};

type Fence = (value: string) => string;

const itemLines = (row: ItemRow, fence: Fence): string[] => {
  const creator = usernameOf(row.creator);
  const lastUpdater = usernameOf(row.lastUpdateUser);
  const revisionId = row.revision?._id;
  return [
    `- _id: ${String(row._id)}`,
    `path: ${fence(String(row.path))}`,
    ...(creator === undefined ? [] : [`creator: ${fence(creator)}`]),
    ...(lastUpdater === undefined ? [] : [`lastUpdateUser: ${fence(lastUpdater)}`]),
    ...(typeof row.updatedAt === 'string' ? [`updatedAt: ${row.updatedAt}`] : []),
    // Only a saved feed reports a read state; a preview keeps its old lines.
    ...(row.read && typeof revisionId === 'string' ? [`revisionId: ${revisionId}`] : []),
    ...(row.read ? [`unread: ${row.read.unread === true}`] : []),
  ];
};

const feedItemsText = (response: FeedItemsResponse, args: Record<string, unknown>, blocks: string[], notes: string[]): string => {
  const { items, nextCursor, newestCursor, degraded } = response;
  const empty = args.unread && nextCursor ? `No unread pages in this batch; more remain — call again with cursor: ${nextCursor}.` : 'No matching pages.';
  return [
    items.length ? `${items.length} item(s):` : empty,
    ...blocks,
    ...(nextCursor ? [`nextCursor: ${nextCursor}`] : []),
    ...(newestCursor ? [`newestCursor: ${newestCursor}`] : []),
    ...degradedLine(degraded),
    ...notes,
  ].join('\n');
};

export const mapFeedItemsResult = (body: unknown, args: Record<string, unknown> = {}): McpToolResult => {
  const response = body as FeedItemsResponse;
  const fence = makeFence();
  const blocks = response.items.map((item) => itemLines(item as ItemRow, fence).join('\n'));
  return okResult(feedItemsText(response, args, blocks, []), { ...(body as Record<string, unknown>), trust: 'untrusted' });
};

type ReadablePage = { path?: unknown; revision?: { body?: unknown } };

/** `GET /pages?page_id=`; undefined when the page can no longer be read. */
const readPage = async (pageId: string, dispatch: Dispatch): Promise<ReadablePage | undefined> => {
  try {
    return ((await dispatch('GET', '/pages', { query: { page_id: pageId } })) as { page?: ReadablePage }).page;
  } catch (err) {
    if (err instanceof ApiToolError) return undefined;
    throw err;
  }
};

const changesSinceRead = async (row: ItemRow, dispatch: Dispatch): Promise<ChangeSummary> => {
  const base = row.read?.lastReadRevisionId;
  if (typeof base !== 'string') return emptyChangeSummary('no_previous_revision');
  try {
    const view = await dispatch('GET', `/pages/${encodeURIComponent(String(row._id))}/changes`, { query: { base_revision_id: base } });
    return formatChangeSummary(view as PageChangeViewResponse);
  } catch (err) {
    if (err instanceof ApiToolError) return emptyChangeSummary('request_failed');
    throw err;
  }
};

/** Headings and texts are author content, so the entries are fenced; counts and reason codes are not. */
const changeTextLines = (summary: ChangeSummary, fence: Fence): string[] => {
  const [head, ...rest] = changeSummaryLines(summary);
  const entries = rest.slice(0, summary.entries.length);
  return [`changes: ${head}`, ...(entries.length ? [fence(entries.join('\n'))] : []), ...rest.slice(summary.entries.length)];
};

type Enriched = { row: ItemRow; body?: string; changes?: ChangeSummary };

/** Adds bodies and changes to the newest items within `FEED_READER_OUTPUT_LIMITS`, one read at a time. */
const enrichItems = async (items: ItemRow[], args: Record<string, unknown>, dispatch: Dispatch) => {
  const enriched: Enriched[] = [];
  const overBudget: string[] = [];
  const unreadable: string[] = [];
  const beyond: string[] = [];
  let usedChars = 0;
  let exhausted = false;
  for (const [index, row] of items.entries()) {
    const id = String(row._id);
    if (index >= FEED_READER_OUTPUT_LIMITS.maxEnrichedItems) {
      beyond.push(id);
      enriched.push({ row });
      continue;
    }
    const entry: Enriched = { row };
    enriched.push(entry);
    if (args.changes) entry.changes = await changesSinceRead(row, dispatch);
    const fallback = entry.changes?.mode === 'full' && entry.changes.reason !== 'no_change';
    if (!args.body && !fallback) continue;
    if (exhausted) {
      overBudget.push(id);
      continue;
    }
    const text = (await readPage(id, dispatch))?.revision?.body;
    if (typeof text !== 'string') {
      unreadable.push(id);
    } else if (usedChars + text.length > FEED_READER_OUTPUT_LIMITS.maxBodyChars) {
      // Every later item goes without too, so that the same input gives the same set of bodies.
      exhausted = true;
      overBudget.push(id);
    } else {
      usedChars += text.length;
      entry.body = text;
    }
  }
  const notes = [
    ...(overBudget.length
      ? [
          `${overBudget.length} page(s) without a body (one response carries at most ${FEED_READER_OUTPUT_LIMITS.maxBodyChars} characters of bodies): ${overBudget.join(', ')}. Read them with crowi_get_page.`,
        ]
      : []),
    ...(unreadable.length ? [`${unreadable.length} page(s) whose body could not be read: ${unreadable.join(', ')}. Try crowi_get_page.`] : []),
    ...(beyond.length
      ? [
          `${beyond.length} item(s) after the first ${FEED_READER_OUTPUT_LIMITS.maxEnrichedItems} have no body or changes: ${beyond.join(', ')}. Call again with the same cursor and limit: ${FEED_READER_OUTPUT_LIMITS.maxEnrichedItems} (nextCursor skips over them).`,
        ]
      : []),
  ];
  return { enriched, notes };
};

export const composeFeedReadResult = async (body: unknown, args: Record<string, unknown>, dispatch: Dispatch): Promise<McpToolResult> => {
  if (!args.body && !args.changes) return mapFeedItemsResult(body, args);
  const response = body as FeedItemsResponse;
  const { enriched, notes } = await enrichItems(response.items as ItemRow[], args, dispatch);
  const fence = makeFence();
  const blocks = enriched.map((entry) =>
    [
      ...itemLines(entry.row, fence),
      ...(entry.changes ? changeTextLines(entry.changes, fence) : []),
      ...(entry.body === undefined ? [] : [`body: ${fence(entry.body)}`]),
    ].join('\n'),
  );
  return okResult(feedItemsText(response, args, blocks, notes), {
    ...(body as Record<string, unknown>),
    items: enriched.map(({ row, ...added }) => ({ ...row, ...added })),
    trust: 'untrusted',
  });
};

/** A read that attaches bodies or changes asks for no more items than it can attach them to, so `nextCursor` skips none. */
const resolveFeedReadInput = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => ({
  ...args,
  limit: args.limit ?? (args.body || args.changes ? FEED_READER_OUTPUT_LIMITS.maxEnrichedItems : FEED_DEFAULT_LIMIT),
});

const FeedReadInputSchema = FeedItemsRequestSchema.extend({
  feed_id: z.string(),
  limit: z.coerce.number().int().min(1).max(FEED_LIMITS.maxLimit).optional(),
  body: z
    .boolean()
    .optional()
    .describe(
      `Attach the Markdown source of the newest ${FEED_READER_OUTPUT_LIMITS.maxEnrichedItems} items, at most ${FEED_READER_OUTPUT_LIMITS.maxBodyChars} characters in all. Without \`limit\`, ${FEED_READER_OUTPUT_LIMITS.maxEnrichedItems} items are read.`,
    ),
  changes: z
    .boolean()
    .optional()
    .describe(
      'For each of those items, say in short plain text what changed since the revision the caller read last. When that cannot be told, the reason and the body are returned instead.',
    ),
}).strict();

// ---- mark read ----
const FeedMarkReadSchema = z
  .object({
    feed_id: z.string(),
    pages: z
      .array(z.object({ page_id: z.string(), revision_id: z.string() }).strict())
      .min(1)
      .max(FEED_READ_LIMITS.maxPageIdsPerRequest)
      .optional()
      .describe('The pages you reported, each with the `revisionId` crowi_read_feed returned for it. A page updated since then is not marked.'),
    all: z.boolean().optional().describe('Mark every unread page of the feed as read. Give either `all: true` or `pages`.'),
    cursor: FeedCursorSchema.optional().describe('With `all: true` only: the `nextCursor` of the previous call.'),
  })
  .strict()
  .refine(({ pages, all }) => (pages !== undefined) !== (all === true), { message: 'Give either pages or all: true, not both and not neither.' })
  .refine(({ all, cursor }) => cursor === undefined || all === true, { message: 'cursor is only for all: true.', path: ['cursor'] })
  .refine(({ pages }) => new Set(pages?.map((page) => page.page_id)).size === (pages?.length ?? 0), {
    message: 'A page_id is given twice.',
    path: ['pages'],
  });

const routeMarkFeedRead = (args: Record<string, unknown>) => {
  if (args.all === true) return { method: 'POST' as const, path: '/feeds/{feed_id}/read-all', body: ['cursor'] };
  const pages = args.pages as Array<{ page_id: string; revision_id: string }>;
  return {
    method: 'POST' as const,
    path: '/feeds/{feed_id}/read',
    json: { page_ids: pages.map((page) => page.page_id), revision_ids: Object.fromEntries(pages.map((page) => [page.page_id, page.revision_id])) },
  };
};

/** How many of the unmarked pages have their path looked up. */
const MAX_UPDATED_PATHS = 10;

const markAllLines = ({ count, truncated, nextCursor }: FeedReadAllResponse, cursor: unknown): string[] => {
  const lines = [`Marked ${count} page(s) read.`];
  if (!truncated) return lines;
  if (nextCursor) return [...lines, `More unread pages may remain; call crowi_mark_feed_read again with all: true and cursor: ${nextCursor}.`];
  const again = cursor === undefined ? 'all: true' : 'all: true and the same cursor';
  return [...lines, `The scan was cut short before any page was inspected (query timed out). Call crowi_mark_feed_read again with ${again}.`];
};

export const composeMarkFeedReadResult = async (body: unknown, args: Record<string, unknown>, dispatch: Dispatch): Promise<McpToolResult> => {
  const structured = { ...(body as Record<string, unknown>), trust: 'untrusted' };
  if (args.all === true) return okResult(markAllLines(body as FeedReadAllResponse, args.cursor).join('\n'), structured);

  const { results } = body as FeedReadResponse;
  const updatedPages: Array<{ pageId: string; path?: string }> = [];
  for (const { pageId } of results.filter((result) => result.updated)) {
    const path = updatedPages.length < MAX_UPDATED_PATHS ? (await readPage(pageId, dispatch))?.path : undefined;
    updatedPages.push({ pageId, ...(typeof path === 'string' ? { path } : {}) });
  }
  const others = results.filter((result) => !result.marked && !result.updated).map((result) => result.pageId);
  const fence = makeFence();
  const lines = [
    `Marked ${results.filter((result) => result.marked).length} of ${results.length} page(s) read.`,
    ...(updatedPages.length
      ? [
          `${updatedPages.length} page(s) not marked because they were updated after you read them. Read them again before marking:`,
          ...updatedPages.map(({ pageId, path }) => (path === undefined ? `- ${pageId}` : `- ${pageId}\npath: ${fence(path)}`)),
        ]
      : []),
    ...(others.length ? [`Not marked (not found or not readable): ${others.join(', ')}`] : []),
  ];
  return okResult(lines.join('\n'), { ...structured, updatedPages });
};

// ---- notification settings ----
const { channel: _channel, ...slackFields } = UpdateFeedSlackNotificationRequestSchema.shape;

const FeedSlackNotifySchema = z
  .object({
    ...slackFields,
    channel: z.string().min(1).max(80).optional().describe('A Slack channel, by name: a public one, or a private one that you and the Crowi app are both in.'),
  })
  .strict()
  .refine((slack) => Object.values(slack).some((value) => value !== undefined), { message: 'Give at least one Slack setting.' });

const FeedNotifySchema = z
  .object({ slack: FeedSlackNotifySchema.optional(), crowi: z.boolean().optional() })
  .strict()
  .refine(({ slack, crowi }) => (slack === undefined) !== (crowi === undefined), { message: 'Give exactly one of slack and crowi.' });

const FeedUpdateInputSchema = UpdateFeedRequestSchema.extend({
  feed_id: z.string(),
  notify: FeedNotifySchema.optional().describe(
    'Change notification settings instead of the feed. `slack` is the digest to a channel, `crowi` your own Crowi notification of this feed.',
  ),
})
  .strict()
  // One call reaches one route, and the notification routes take no feed field.
  .refine(({ feed_id: _feedId, notify, ...fields }) => notify === undefined || Object.values(fields).every((value) => value === undefined), {
    message: 'notify cannot be combined with other fields, including version. Send them in separate calls.',
    path: ['notify'],
  });

type SlackNotify = z.infer<typeof FeedSlackNotifySchema>;
type Notify = { slack?: SlackNotify; crowi?: boolean };

const CHANNEL_NOT_FOUND = 'No Slack channel that can be chosen has that name.';
const CHANNEL_LIST_INCOMPLETE =
  'The Slack channel list is incomplete, so this channel could not be looked up. Check the exact channel name and try again later.';

const CHANNEL_LIST_ADVICE: Record<SlackChannelListReason, string> = {
  unsupported: 'Ask an administrator to update the Slack app.',
  'not-configured': 'Ask an administrator to connect Slack.',
  'rate-limited': 'Try again later.',
  transient: 'Try again later.',
  rejected: 'Ask an administrator to check the Slack settings.',
};

/** Why a name may be missing from the list: a private channel is offered only to the member who shares it with the app. */
const PRIVATE_CHANNELS_ADVICE: Record<SlackChannelPrivateChannels, string> = {
  included: '',
  'app-update-needed': ' Private channels are not listed until an administrator updates the Slack app.',
  'no-email': ' Private channels are not listed until your email address is confirmed (resetting your password confirms it).',
  'no-slack-user': ' Private channels are not listed because no Slack account has your email address.',
  unavailable: ' Private channels could not be listed right now. Try again later.',
};

const normalizeChannelName = (name: string): string => name.trim().replace(/^#/, '').toLowerCase();

/** A channel is given by name, and the route takes `{ id }`. */
const resolveFeedNotifyInput = async (args: Record<string, unknown>, dispatch: Dispatch): Promise<Record<string, unknown>> => {
  const notify = args.notify as Notify | undefined;
  const wanted = notify?.slack?.channel;
  if (wanted === undefined) return args;
  const list = (await dispatch('GET', `/feeds/${encodeURIComponent(String(args.feed_id))}/notify/slack/channels`)) as SlackChannelListResponse;
  if (!list.available) {
    const advice = list.reason ? ` ${CHANNEL_LIST_ADVICE[list.reason]}` : '';
    throw new ApiToolError(503, {
      error: { code: 'SERVICE_UNAVAILABLE', message: `The Slack channel list is unavailable (${list.reason}).${advice}` },
    });
  }
  const found = list.channels.find((channel) => channel.name.toLowerCase() === normalizeChannelName(wanted));
  if (!found) {
    const message = `${list.truncated ? CHANNEL_LIST_INCOMPLETE : CHANNEL_NOT_FOUND}${PRIVATE_CHANNELS_ADVICE[list.privateChannels] ?? ''}`;
    throw new ApiToolError(400, { error: { code: 'VALIDATION_ERROR', message, details: { fieldErrors: { channel: [message] } } } });
  }
  return { ...args, notify: { slack: { ...notify?.slack, channel: { id: found.id } } }, channelIsMember: found.isMember };
};

const routeFeedUpdate = (args: Record<string, unknown>) => {
  const notify = args.notify as Notify | undefined;
  if (notify?.slack) return { method: 'PATCH' as const, path: '/feeds/{feed_id}/notify/slack', json: notify.slack };
  if (notify?.crowi !== undefined) return { method: 'PATCH' as const, path: '/feeds/{feed_id}/notify/crowi', json: { enabled: notify.crowi } };
  return undefined;
};

const NOT_IN_CHANNEL_NOTE = 'note: the Slack app is not in this channel — add the Crowi app to it in Slack, or sends to it will fail.';

const onOff = (value: boolean): string => (value ? 'on' : 'off');

export const mapFeedNotifyResult = (body: unknown, args: Record<string, unknown>): McpToolResult => {
  const structured = { ...(body as Record<string, unknown>), trust: 'untrusted' };
  if ((args.notify as Notify).crowi !== undefined) {
    return okResult(`crowi notifications: ${onOff((body as FeedNotificationCrowiResponse).enabled)}`, structured);
  }
  const { owner, slack, slackState, crowi } = body as FeedNotificationSettingsResponse;
  const fence = makeFence();
  const lines = [
    `owner: ${fence(owner.name)}`,
    `slack: ${onOff(slack.enabled)}`,
    `channel: ${slack.channel ? (slack.channel.name === null ? 'private channel' : fence(slack.channel.name)) : 'none'}`,
    `timing: ${slack.timing}`,
    `timeOfDay: ${slack.timeOfDay} (${slack.timeZone})`,
    `content: ${slack.content}`,
    `pageScope: ${slack.pageScope}`,
    `slack available: ${slack.available ? 'yes' : 'no'}`,
    `crowi notifications: ${onOff(crowi.enabled)}`,
    ...(slackState?.paused
      ? [`Slack sending is paused after repeated failures (${slackState.lastFailureCode}). Resume it in the Web notification settings screen.`]
      : []),
    ...(slackState?.lastFailureCode ? [`last failure: ${slackState.lastFailureCode}`] : []),
    ...(args.channelIsMember === false ? [NOT_IN_CHANNEL_NOTE] : []),
  ];
  return okResult(lines.join('\n'), structured);
};

const mapUpdateFeedResult = (body: unknown, args: Record<string, unknown>): McpToolResult =>
  args.notify ? mapFeedNotifyResult(body, args) : mapFeedResult(body);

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
      'Describe the feed definition grammar: conditions and whether each is available on this server (`text`, the keyword condition, depends on the search driver: the default one matches the path or current body literally and case-insensitively, a search engine reads its own search syntax), limits, visibility (`private`, `restricted` with an `audience` of users and roles, or `workspace`) and how `since` polling works. `roles` lists the roles you can name in an `author` condition; when you pick from it, send `expectedRoleIds` (the ids, in the same order) with `roles`. Role conditions need page access policies. A token without `roles:read` (every external connector) lists only your own roles, so a role condition saved on the Web may be hidden and reported as `degraded`. Read this first, before writing a definition.',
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
    description: `Save a feed definition. A definition with a \`text\` condition is refused when this server cannot evaluate it. ${SHARING_DISCLOSURE}`,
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
    description: `Change a feed you own. Omitted fields stay as they are, \`description: null\` removes it, and a given \`definition\` replaces the whole one, including conditions hidden from you. A new definition with a \`text\` condition is refused when this server cannot evaluate it. Without \`visibility\` a shared feed stays shared, so what you add is shown at once to everyone it is shared with. ${SHARING_DISCLOSURE} ${NOTIFY_SETTINGS}`,
    method: 'PATCH',
    path: '/feeds/{feed_id}',
    schema: FeedUpdateInputSchema,
    kind: 'body',
    scope: 'feeds:write',
    requestFrom: () => ({ headers: {}, omitFromBody: ['notify'] }),
    resolveInput: resolveFeedNotifyInput,
    routeFrom: routeFeedUpdate,
    resultMapper: mapUpdateFeedResult,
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
    description:
      'List feeds: your own (`scope: mine`), the `workspace` feeds and the `restricted` feeds you can open, your own included (`shared`), or both (`all`, the default).',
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
      `Reading a feed never marks pages read — use crowi_mark_feed_read when the user asks or agrees. Keep each revisionId and pass it to crowi_mark_feed_read. The first read on a feed records the user's read baseline 7 days back, so pages updated before that count as read. ${KEYWORD_EVALUATION}`,
    method: 'GET',
    path: '/feeds/{feed_id}/items',
    schema: FeedReadInputSchema,
    kind: 'query',
    scope: 'feeds:read pages:read',
    resolveInput: resolveFeedReadInput,
    requestFrom: () => ({ headers: {}, omitFromBody: ['body', 'changes'] }),
    compose: composeFeedReadResult,
    errorMapper: mapFeedError,
  },
  {
    name: 'crowi_mark_feed_read',
    description:
      'Mark pages of a saved feed as read for the caller. Reading a feed does not mark pages read: call this only when the user asks, or after you report what you read and the user agrees. Use all: true only when the user explicitly asks to mark everything as read; a plain "mark them read" after your report means the pages you reported, passed in pages. all: true also marks pages you did not read and pages updated after you read them. It handles a limited number of pages per call: call again with cursor only when the result gives a nextCursor, and retry when the result says the scan was cut short.',
    method: 'POST',
    path: '/feeds/{feed_id}/read',
    schema: FeedMarkReadSchema,
    kind: 'body',
    scope: 'feeds:read pages:read',
    routeFrom: routeMarkFeedRead,
    compose: composeMarkFeedReadResult,
    errorMapper: mapFeedError,
  },
];
