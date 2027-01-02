import {
  type ChangeSummary,
  changeSummaryLines,
  CreateFeedRequestSchema,
  emptyChangeSummary,
  FEED_READER_OUTPUT_LIMITS,
  type Feed,
  FeedItemsRequestSchema,
  type FeedItemsResponse,
  type FeedListResponse,
  type FeedNotificationCrowiResponse,
  type FeedNotificationSettingsResponse,
  FeedPreviewRequestSchema,
  FeedReadAllRequestSchema,
  type FeedReadAllResponse,
  FeedReadRequestSchema,
  type FeedReadResponse,
  type FeedResponse,
  type FeedSchemaResponse,
  type FeedSummary,
  feedValidationDetails,
  formatChangeSummary,
  ListFeedsRequestSchema,
  type PageChangeViewResponse,
  type SlackChannelListReason,
  type SlackChannelListResponse,
  type SlackChannelPrivateChannels,
  UpdateFeedRequestSchema,
  UpdateFeedSlackNotificationRequestSchema,
} from '@crowi/api-contract';
import type { Command } from 'commander';

import { resolveBody } from '../lib/body-input';
import type { Profile } from '../lib/config';
import { renderRecords, resolveFormat } from '../lib/format';
import { authedFetch, CliError, EXIT } from '../lib/http';
import { type OutputOptions, warn } from '../lib/output';
import {
  DELETED_USER_LABEL,
  FEED_LOGIN_SCOPE,
  type ListedPage,
  PAGE_DISPLAY_COLUMNS,
  rethrowFeedScopeHint,
  rethrowNewerEndpointHint,
  requireProfile,
  toPageDisplayRow,
} from './_shared';

/** Flags shared by the commands that take a definition. */
interface DefinitionOptions {
  file?: string;
  stdin?: boolean;
  pathGlob?: string[];
  pathPrefix?: string[];
  author?: string[];
  authorRole?: string[];
  lastUpdater?: string[];
  within?: string;
  text?: string[];
}

interface OutputModeOptions {
  format?: string;
  template?: string;
}

const invalid = (message: string): CliError => new CliError(message, { exitCode: EXIT.INVALID });

type FieldDetails = { fieldErrors?: Record<string, string[] | undefined>; formErrors?: string[] };

const fieldLines = (details: FieldDetails): string =>
  [...Object.values(details.fieldErrors ?? {}).flatMap((v) => v ?? []), ...(details.formErrors ?? [])].join('; ');

/** Check outgoing values against the contract before the round trip; the message has the server's field-path form. */
function preflight<T>(
  schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: Parameters<typeof feedValidationDetails>[0] } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw invalid(fieldLines(feedValidationDetails(parsed.error)));
  }
  return parsed.data;
}

/**
 * Error mapping of every feed command. A `404` means two things: a command that takes a feed id answers for a feed
 * the caller cannot see, the others can only get it from a server without feed routes. `newCommand` names a command
 * whose routes an older server with feeds may lack, where the two cannot be told apart.
 */
export function reportFeedError(err: unknown, target: { feedId: string; newCommand?: string } | { command: string }): never {
  if (err instanceof CliError && err.status === 404) {
    if ('feedId' in target) {
      const older = target.newCommand ? ` (or this Crowi instance may not support \`${target.newCommand}\`, which requires a newer Crowi version)` : '';
      throw new CliError(`feed not found: ${target.feedId}${older}`, { exitCode: EXIT.NOT_FOUND, apiCode: err.apiCode, status: err.status });
    }
    rethrowNewerEndpointHint(err, target.command);
  }
  if (err instanceof CliError && err.apiCode === 'VALIDATION_ERROR') {
    const details = (err.rawBody as { error?: { details?: FieldDetails } } | undefined)?.error?.details;
    const lines = details ? fieldLines(details) : '';
    throw new CliError(lines || err.message, { exitCode: EXIT.INVALID, apiCode: err.apiCode, status: err.status });
  }
  rethrowFeedScopeHint(err, FEED_LOGIN_SCOPE);
}

/** The definition the condition flags describe, or `undefined` when none was given. */
export function buildFeedDefinition(options: DefinitionOptions): unknown {
  const match: unknown[] = [];
  if (options.pathGlob) match.push({ field: 'path', op: 'glob', values: options.pathGlob });
  if (options.pathPrefix) match.push({ field: 'path', op: 'prefix', values: options.pathPrefix });
  if (options.author || options.authorRole) {
    match.push({ field: 'author', ...(options.author ? { users: options.author } : {}), ...(options.authorRole ? { roles: options.authorRole } : {}) });
  }
  if (options.lastUpdater) match.push({ field: 'lastUpdater', users: options.lastUpdater });
  if (options.within !== undefined) match.push({ field: 'updatedAt', after: { within: options.within } });
  if (options.text) {
    // Collected rather than overwritten so that a second keyword is refused instead of replacing the first.
    if (options.text.length > 1) throw invalid('--text can be given only once');
    match.push({ field: 'text', query: options.text[0] });
  }
  return match.length === 0 ? undefined : { schemaVersion: 1, match, sort: { by: 'updatedAt', dir: 'desc' } };
}

/** The definition from `--file` / `--stdin` / the flags (exclusive), not yet validated; `undefined` when none is given. */
async function readDefinition(options: DefinitionOptions): Promise<unknown> {
  const flags = buildFeedDefinition(options);
  if ([options.file !== undefined, options.stdin === true, flags !== undefined].filter(Boolean).length > 1) {
    throw invalid('choose only one definition source: --file, --stdin, or the condition flags');
  }
  if (flags !== undefined) return flags;
  const text = await resolveBody({ file: options.file, stdin: options.stdin });
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw invalid(`the definition is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('the definition must be a JSON object');
  }
  return value;
}

async function requireDefinition(options: DefinitionOptions): Promise<unknown> {
  const definition = await readDefinition(options);
  if (definition === undefined) {
    throw invalid(
      'give a definition with --file, --stdin, or the condition flags (--path-glob, --path-prefix, --author, --author-role, --last-updater, --within, --text)',
    );
  }
  return definition;
}

const collect = (value: string, previous: string[] | undefined): string[] => [...(previous ?? []), value];

const withDefinitionOptions = (command: Command): Command =>
  command
    .option('--file <path>', 'read the definition (JSON) from a file')
    .option('--stdin', 'read the definition (JSON) from standard input')
    .option('--path-glob <glob>', 'match paths by glob, "*" being a whole segment (repeatable)', collect)
    .option('--path-prefix <prefix>', 'match paths by prefix (repeatable)', collect)
    .option('--author <username>', 'match pages created by this user (repeatable)', collect)
    .option('--author-role <name>', 'match pages created by a member of this role; with --author, either one (repeatable)', collect)
    .option('--last-updater <username>', 'match pages last updated by this user (repeatable)', collect)
    .option('--within <duration>', 'match pages updated within this long: a number followed by h, d or w (e.g. 14d)')
    .option('--text <query>', 'match pages by keyword (once); how it matches depends on the search driver', collect);

const SHARING_HELP = `
Visibility: private (only you), restricted (the users and roles you share it with) or workspace (every active user).
A restricted feed needs at least one --share-with-user or --share-with-role. Only you can see who it is shared with,
and naming yourself is dropped, since you always see your feed.
A restricted or workspace feed shows its name, description, path values, usernames and keyword to everyone who can
open it. Role names are shown only to readers who can select those roles; other role entries are hidden and may be
only partially evaluated. Each reader sees only pages they can read, and may infer role membership from the
authors of matching pages. "crowi feed schema" lists the roles you can select: without roles:read, only your
own, so a role saved on the Web can be hidden from you. --author-role and --share-with-role need page access policies.`;

/** Flags shared by the commands that set who a restricted feed is shared with. */
interface AudienceOptions {
  shareWithUser?: string[];
  shareWithRole?: string[];
}

const withAudienceOptions = (command: Command): Command =>
  command
    .option('--share-with-user <username>', 'share a restricted feed with this user (repeatable)', collect)
    .option('--share-with-role <name>', 'share a restricted feed with the members of this role (repeatable)', collect);

/**
 * The audience the share flags describe, or `undefined` when none was given. `visibility` is the value the request will
 * have, or `undefined` when it leaves the saved one, which only the server knows.
 */
function buildAudience(options: AudienceOptions, visibility: string | undefined): { users: string[]; roles: string[] } | undefined {
  if (!options.shareWithUser && !options.shareWithRole) return undefined;
  if (visibility !== undefined && visibility !== 'restricted') {
    throw invalid('--share-with-user and --share-with-role need --visibility restricted');
  }
  return { users: options.shareWithUser ?? [], roles: options.shareWithRole ?? [] };
}

/** DEL and C1 are the control characters JSON leaves raw; escaped, the text parses to the same value. */
const printableJson = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(/[\u007f-\u009f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** `render` for feed values, which carry role names: no JSON it prints can drive the terminal. */
function renderFeedValue(value: unknown, human: string | (() => string) | undefined, opts: OutputOptions): void {
  const text = opts.json ? undefined : typeof human === 'function' ? human() : human;
  process.stdout.write(`${text ?? printableJson(value)}\n`);
}

const withFormatOptions = (command: Command): Command =>
  command
    .option('--format <mode>', 'output format: human | table | template | json')
    .option('--template <tpl>', "row template with {{field}} placeholders, e.g. '{{path}}\\t{{updatedAt}}'");

const feedPath = (id: string): string => `/feeds/${encodeURIComponent(id)}`;

const userLabel = (user: Feed['owner']): string => (user.deleted ? DELETED_USER_LABEL : user.username);

function warnDegraded(degraded: { clauses: string[] } | undefined): void {
  if (degraded?.clauses.length) {
    warn(`not evaluated (results are incomplete): ${degraded.clauses.join(', ')}`);
  }
}

const feedLines = (feed: Feed): string[] => [
  `id: ${feed.id}`,
  `name: ${feed.name}`,
  ...(feed.description === null ? [] : [`description: ${feed.description}`]),
  `owner: ${userLabel(feed.owner)}`,
  `visibility: ${feed.visibility}`,
  ...(feed.audience ? [`audience: ${printableJson(feed.audience)}`] : []),
  `createdAt: ${feed.createdAt}`,
  `updatedAt: ${feed.updatedAt}`,
  `definition: ${printableJson(feed.definition)}`,
];

const savedText = (verb: string, { feed, notice }: FeedResponse): string =>
  [`${verb} feed ${feed.id} (${feed.visibility}): ${feed.name}`, ...(notice ? [notice] : [])].join('\n');

const itemLine = (page: ListedPage): string => {
  const row = toPageDisplayRow(page);
  return `${row.path}  ${row.updatedAt}  ${row.lastUpdateUser}`;
};

/** Item rows as `read` and `preview` print them. */
function renderItems(body: FeedItemsResponse, mode: ReturnType<typeof resolveFormat>, template: string | undefined, emptyHuman = 'No matching pages.'): void {
  const items = body.items as ListedPage[];
  renderRecords(body, mode === 'table' ? items.map(toPageDisplayRow) : items, mode, {
    template,
    columns: PAGE_DISPLAY_COLUMNS,
    emptyHuman,
    humanLine: (record) => itemLine(record as ListedPage),
  });
}

type ItemRow = ListedPage & {
  revision?: { _id?: unknown } | null;
  read?: { unread?: unknown; lastReadRevisionId?: unknown };
};

type EnrichedRow = ItemRow & { body?: string; changes?: ChangeSummary };

type ReadablePage = { path?: unknown; revision?: { body?: unknown } };

/** A failed read of one item leaves that item without the part; a lost login or a missing scope stops the command. */
const isItemFailure = (err: unknown): err is CliError =>
  err instanceof CliError && err.status !== undefined && err.status !== 401 && err.apiCode !== 'INSUFFICIENT_SCOPE';

/** `GET /pages?page_id=`; undefined when the page can no longer be read. */
async function readPage(profile: Profile, pageId: string): Promise<ReadablePage | undefined> {
  try {
    return (await authedFetch<{ page?: ReadablePage }>(profile, 'GET', '/pages', { query: { page_id: pageId } })).page;
  } catch (err) {
    if (isItemFailure(err)) return undefined;
    throw err;
  }
}

/** The changes since the revision read last; `unsupported` when this server has no route for them. */
async function changesSinceRead(profile: Profile, row: ItemRow): Promise<ChangeSummary | 'unsupported'> {
  const base = row.read?.lastReadRevisionId;
  if (typeof base !== 'string') return emptyChangeSummary('no_previous_revision');
  try {
    const path = `/pages/${encodeURIComponent(String(row._id))}/changes`;
    return formatChangeSummary(await authedFetch<PageChangeViewResponse>(profile, 'GET', path, { query: { base_revision_id: base } }));
  } catch (err) {
    if (!isItemFailure(err)) throw err;
    // A missing route answers 404 without `PAGE_NOT_FOUND`; a page that became unreadable answers with it.
    if (err.status === 404 && err.apiCode !== 'PAGE_NOT_FOUND') return 'unsupported';
    return emptyChangeSummary('request_failed');
  }
}

/** Adds bodies and changes to the newest items as `crowi_read_feed` does, one request at a time. */
async function enrichFeedItems(profile: Profile, items: ItemRow[], options: { body?: boolean; changes?: boolean }) {
  const enriched: EnrichedRow[] = [];
  const overBudget: string[] = [];
  const unreadable: string[] = [];
  const beyond: string[] = [];
  let usedChars = 0;
  let exhausted = false;
  let changesUnsupported = false;
  for (const [index, row] of items.entries()) {
    const id = String(row._id);
    const entry: EnrichedRow = { ...row };
    enriched.push(entry);
    if (index >= FEED_READER_OUTPUT_LIMITS.maxEnrichedItems) {
      beyond.push(id);
      continue;
    }
    if (options.changes && !changesUnsupported) {
      const changes = await changesSinceRead(profile, row);
      if (changes === 'unsupported') {
        changesUnsupported = true;
        warn('this Crowi instance may not support `feed read --changes` (requires a newer Crowi version); showing bodies only.');
      } else {
        entry.changes = changes;
      }
    }
    // A page whose changes cannot be told is shown whole instead.
    const fallback = options.changes && (entry.changes === undefined || (entry.changes.mode === 'full' && entry.changes.reason !== 'no_change'));
    if (!options.body && !fallback) continue;
    if (exhausted) {
      overBudget.push(id);
      continue;
    }
    const text = (await readPage(profile, id))?.revision?.body;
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
  const { maxBodyChars, maxEnrichedItems } = FEED_READER_OUTPUT_LIMITS;
  const notes = [
    ...(overBudget.length
      ? [
          `${overBudget.length} page(s) without a body (one response carries at most ${maxBodyChars} characters of bodies): ${overBudget.join(', ')}. Read them with crowi get <page-id>.`,
        ]
      : []),
    ...(unreadable.length ? [`${unreadable.length} page(s) whose body could not be read: ${unreadable.join(', ')}. Try crowi get <page-id>.`] : []),
    ...(beyond.length
      ? [
          `${beyond.length} item(s) after the first ${maxEnrichedItems} have no body or changes: ${beyond.join(', ')}. Run the command again with the same --cursor and --limit ${maxEnrichedItems} (the Continue cursor skips over them).`,
        ]
      : []),
  ];
  return {
    items: enriched,
    notes,
    enrichment: {
      enriched: items.length - beyond.length,
      notEnriched: beyond.length,
      bodiesOmitted: overBudget.length,
      bodiesUnavailable: unreadable.length,
    },
  };
}

const enrichedLines = (row: EnrichedRow): string[] => {
  const [head, ...entries] = row.changes ? changeSummaryLines(row.changes) : [];
  return [
    itemLine(row),
    ...(head === undefined ? [] : [`changes: ${head}`, ...entries]),
    ...(row.body === undefined ? [] : ['body:', row.body.replace(/\n+$/, '')]),
  ];
};

/** The human output of `read --body` / `--changes`. */
function renderEnrichedItems(items: EnrichedRow[], notes: string[], emptyHuman: string): void {
  const lines = items.length ? [...items.flatMap(enrichedLines), ...notes] : [emptyHuman];
  process.stdout.write(`${lines.join('\n')}\n`);
}

/** Whether the output put this page's content in front of the reader. */
const wasShown = ({ body, changes }: EnrichedRow): boolean => body !== undefined || changes?.mode === 'changes' || changes?.reason === 'no_change';

/** A `mark-read` line for the unread pages among `rows`, with the revision each was read at. */
function markAsReadLines(feedId: string, rows: ItemRow[]): string[] {
  const pages = rows.flatMap((row) => (row.read?.unread === true && typeof row.revision?._id === 'string' ? [`${String(row._id)}@${row.revision._id}`] : []));
  return pages.length ? [`Mark as read: crowi feed mark-read ${feedId} ${pages.join(' ')}`] : [];
}

interface ReadOptions extends OutputModeOptions {
  since?: string;
  cursor?: string;
  limit?: string;
  unread?: boolean;
  body?: boolean;
  changes?: boolean;
}

function continueLine(feedId: string, options: ReadOptions, nextCursor: string): string {
  const flags = [
    ...(options.since ? [`--since ${options.since}`] : []),
    ...((options.body || options.changes) && options.limit !== undefined ? [`--limit ${options.limit}`] : []),
    ...(options.unread ? ['--unread'] : []),
    ...(options.body ? ['--body'] : []),
    ...(options.changes ? ['--changes'] : []),
    `--cursor ${nextCursor}`,
  ];
  return `Continue: crowi feed read ${feedId} ${flags.join(' ')}`;
}

/** `<page-id>` or `<page-id>@<revision-id>`, as `read` prints them. */
function parseReadPages(args: string[]): { page_ids: string[]; revision_ids?: Record<string, string> } {
  const pageIds: string[] = [];
  const revisions: Array<[string, string]> = [];
  for (const arg of args) {
    const at = arg.indexOf('@');
    const pageId = at === -1 ? arg : arg.slice(0, at);
    const revisionId = at === -1 ? undefined : arg.slice(at + 1);
    if (pageId === '' || revisionId === '') throw invalid(`give each page as <page-id> or <page-id>@<revision-id>: ${arg}`);
    if (pageIds.includes(pageId)) throw invalid(`the page ${pageId} is given twice`);
    pageIds.push(pageId);
    if (revisionId !== undefined) revisions.push([pageId, revisionId]);
  }
  return { page_ids: pageIds, ...(revisions.length ? { revision_ids: Object.fromEntries(revisions) } : {}) };
}

/** How many of the unmarked pages have their path looked up. */
const MAX_UPDATED_PATHS = 10;

async function markedLines(profile: Profile, { results }: FeedReadResponse): Promise<string[]> {
  const updated: string[] = [];
  for (const [index, { pageId }] of results.filter((result) => result.updated).entries()) {
    const path = index < MAX_UPDATED_PATHS ? (await readPage(profile, pageId))?.path : undefined;
    updated.push(typeof path === 'string' ? `${pageId}  ${path}` : pageId);
  }
  const others = results.filter((result) => !result.marked && !result.updated).map((result) => result.pageId);
  return [
    `Marked ${results.filter((result) => result.marked).length} of ${results.length} page(s) read.`,
    ...(updated.length ? [`Not marked (updated since you read them): ${updated.length}`, ...updated] : []),
    ...(others.length ? [`Not marked: ${others.join(', ')}`] : []),
  ];
}

function markAllLines(feedId: string, { count, truncated, nextCursor }: FeedReadAllResponse, cursor: string | undefined): string[] {
  const lines = [`Marked ${count} page(s) read.`];
  if (!truncated) return lines;
  const command = `crowi feed mark-read ${feedId} --all`;
  if (nextCursor) return [...lines, `Continue: ${command} --cursor ${nextCursor}`];
  const again = cursor === undefined ? command : `${command} --cursor ${cursor}`;
  return [...lines, `Scan cut short before any page was inspected (query timed out). Retry: ${again}`];
}

interface NotifyOptions {
  crowi?: string;
  slack?: string;
  timing?: string;
  time?: string;
  timezone?: string;
  content?: string;
  pageScope?: string;
  channel?: string;
}

/** The value a hyphenated CLI choice stands for. */
function choose<T>(flag: string, value: string | undefined, choices: Record<string, T>): T | undefined {
  if (value === undefined) return undefined;
  if (!Object.hasOwn(choices, value)) throw invalid(`${flag} must be one of: ${Object.keys(choices).join(', ')}`);
  return choices[value];
}

const ON_OFF = { on: true, off: false };

const CHANNEL_LIST_ADVICE: Record<SlackChannelListReason, string> = {
  unsupported: 'Ask an administrator to update the Slack app.',
  'not-configured': 'Ask an administrator to connect Slack.',
  'rate-limited': 'Try again later.',
  transient: 'Try again later.',
  rejected: 'Ask an administrator to check the Slack settings.',
};

const NOT_IN_CHANNEL_NOTE = 'note: the Slack app is not in this channel — add the Crowi app to it in Slack, or sends to it will fail.';

/** Why a name may be missing from the list: a private channel is offered only to the member who shares it with the app. */
const PRIVATE_CHANNELS_ADVICE: Record<SlackChannelPrivateChannels, string> = {
  included: '',
  'app-update-needed': ' Private channels are not listed until an administrator updates the Slack app.',
  'no-email': ' Private channels are not listed until your email address is confirmed (resetting your password confirms it).',
  'no-slack-user': ' Private channels are not listed because no Slack account has your email address.',
  unavailable: ' Private channels could not be listed right now. Try again later.',
};

/** A channel is given by name, and the route takes `{ id }`. */
async function resolveSlackChannel(profile: Profile, feedId: string, wanted: string) {
  const list = await authedFetch<SlackChannelListResponse>(profile, 'GET', `${feedPath(feedId)}/notify/slack/channels`);
  if (!list.available) {
    const advice = list.reason ? ` ${CHANNEL_LIST_ADVICE[list.reason]}` : '';
    throw new CliError(`The Slack channel list is unavailable (${list.reason}).${advice}`, { exitCode: EXIT.UNAVAILABLE });
  }
  const name = wanted.trim().replace(/^#/, '').toLowerCase();
  const found = list.channels.find((channel) => channel.name.toLowerCase() === name);
  if (!found) {
    const message = list.truncated
      ? 'The Slack channel list is incomplete, so this channel could not be looked up. Check the exact channel name and try again later.'
      : 'No Slack channel that can be chosen has that name.';
    // A server without private channels sends no `privateChannels`.
    throw invalid(`${message}${PRIVATE_CHANNELS_ADVICE[list.privateChannels] ?? ''}`);
  }
  return found;
}

/** The zone the digest time of a first opt-in is read in, as the Web settings screen picks it. */
async function firstOptInTimeZone(profile: Profile, feedId: string): Promise<string | undefined> {
  const { slack } = await authedFetch<FeedNotificationSettingsResponse>(profile, 'GET', `${feedPath(feedId)}/notify`);
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return !slack.enabled && slack.timeZone === 'UTC' && local && local !== 'UTC' ? local : undefined;
}

const onOff = (value: boolean): string => (value ? 'on' : 'off');

function notifyLines({ owner, slack, slackState, crowi }: FeedNotificationSettingsResponse): string[] {
  return [
    `owner: ${owner.name}`,
    `slack: ${onOff(slack.enabled)}`,
    `channel: ${slack.channel ? (slack.channel.name ?? 'private channel') : 'none'}`,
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
  ];
}

/**
 * `crowi feed …` — saved feeds (RFC-0027). Reading needs `feeds:read` (items also `pages:read`), changing needs
 * `feeds:write`; none of the feed scopes is in the default login scope.
 */
export function registerFeed(program: Command): void {
  const feed = program.command('feed').description('Work with saved feeds (needs feeds:read / feeds:write)');

  withFormatOptions(feed.command('list').description('List your own feeds and the ones shared with you'))
    .option('--scope <scope>', 'mine | shared | all (default all)')
    .option('--limit <n>', 'max feeds (1-100, default 50)')
    .option('--cursor <c>', 'continue from a previous nextCursor')
    .action(async (options: OutputModeOptions & { scope?: string; limit?: string; cursor?: string }, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const mode = resolveFormat({ format: options.format, template: options.template, json: globals.json });
      const query = preflight(ListFeedsRequestSchema, { scope: options.scope, limit: options.limit, cursor: options.cursor });
      let body: FeedListResponse;
      try {
        body = await authedFetch<FeedListResponse>(profile, 'GET', '/feeds', { query });
      } catch (err) {
        reportFeedError(err, { command: 'feed list' });
      }
      const rows = mode === 'table' ? body.feeds.map((row) => ({ ...row, owner: { ...row.owner, username: userLabel(row.owner) } })) : body.feeds;
      renderRecords(body, rows, mode, {
        template: options.template,
        columns: ['id', 'name', 'visibility', 'owner.username', 'updatedAt'],
        emptyHuman: 'No feeds.',
        humanLine: (record) => {
          const row = record as FeedSummary;
          return `${row.id}  ${row.visibility}  ${row.name} (${userLabel(row.owner)})`;
        },
      });
      if (mode === 'human' && body.nextCursor) {
        const scope = options.scope ? ` --scope ${options.scope}` : '';
        process.stdout.write(`Continue: crowi feed list${scope} --cursor ${body.nextCursor}\n`);
      }
    });

  feed
    .command('show <id>')
    .description('Show a feed and its definition')
    .action(async (id: string, _options: unknown, command: Command) => {
      const { profile, globals } = requireProfile(command);
      let body: FeedResponse;
      try {
        body = await authedFetch<FeedResponse>(profile, 'GET', feedPath(id));
      } catch (err) {
        reportFeedError(err, { feedId: id });
      }
      warnDegraded(body.feed.degraded);
      renderFeedValue(body, () => feedLines(body.feed).join('\n'), globals);
    });

  withFormatOptions(feed.command('read <id>').description('Read the pages of a feed, newest first'))
    .option('--since <cursor>', 'only pages newer than a previous newestCursor')
    .option('--cursor <c>', 'continue from a previous nextCursor')
    .option('--limit <n>', 'max pages (1-100, default 50; 10 with --body or --changes)')
    .option('--unread', 'only the pages you have not read')
    .option('--body', `add the Markdown source of the newest ${FEED_READER_OUTPUT_LIMITS.maxEnrichedItems} pages (human or json output)`)
    .option('--changes', 'add what changed since you last read each of those pages (human or json output)')
    .addHelpText(
      'after',
      '\nTo poll: follow the Continue line with the same --since until there is none, then store the Newest value of the first page.\nReading marks nothing as read; see "crowi feed mark-read".',
    )
    .action(async (id: string, options: ReadOptions, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const mode = resolveFormat({ format: options.format, template: options.template, json: globals.json });
      const enrich = options.body === true || options.changes === true;
      if (enrich && mode !== 'human' && mode !== 'json') {
        throw invalid('--body and --changes need --format human or json');
      }
      const query = preflight(FeedItemsRequestSchema, {
        since: options.since,
        cursor: options.cursor,
        // No more items than can carry a body or changes, so that the cursor skips none.
        limit: options.limit ?? (enrich ? FEED_READER_OUTPUT_LIMITS.maxEnrichedItems : undefined),
        unread: options.unread,
      });
      let body: FeedItemsResponse;
      try {
        body = await authedFetch<FeedItemsResponse>(profile, 'GET', `${feedPath(id)}/items`, { query });
      } catch (err) {
        reportFeedError(err, { feedId: id });
      }
      const rows = body.items as ItemRow[];
      // A server without read state ignores `unread`; showing every page as the unread ones would mislead.
      if ((options.unread || options.changes) && rows.some((row) => !row.read)) {
        const flag = options.unread ? '--unread' : '--changes';
        throw new CliError(`this Crowi instance may not support \`feed read ${flag}\` (requires a newer Crowi version).`, { exitCode: EXIT.NOT_FOUND });
      }
      warnDegraded(body.degraded);
      const empty = options.unread && body.nextCursor ? 'No unread pages in this batch; more remain.' : 'No matching pages.';
      let marked: ItemRow[] = options.unread ? rows : [];
      if (enrich) {
        let result: Awaited<ReturnType<typeof enrichFeedItems>>;
        try {
          result = await enrichFeedItems(profile, rows, options);
        } catch (err) {
          reportFeedError(err, { feedId: id });
        }
        if (mode === 'json') {
          process.stdout.write(`${printableJson({ ...body, items: result.items, enrichment: result.enrichment })}\n`);
          return;
        }
        renderEnrichedItems(result.items, result.notes, empty);
        marked = result.items.filter(wasShown);
      } else {
        renderItems(body, mode, options.template, empty);
      }
      if (mode !== 'human') return;
      for (const line of markAsReadLines(id, marked)) process.stdout.write(`${line}\n`);
      if (body.nextCursor) process.stdout.write(`${continueLine(id, options, body.nextCursor)}\n`);
      if (body.newestCursor) process.stdout.write(`Newest: ${body.newestCursor}\n`);
    });

  feed
    .command('mark-read <id> [page...]')
    .description('Mark pages of a feed as read: <page-id> or <page-id>@<revision-id> (not marked if updated since that revision)')
    .option('--all', 'mark everything unread at the time of the call, including pages updated after you read them')
    .option('--cursor <c>', 'with --all: continue from a previous nextCursor')
    .action(async (id: string, pages: string[], options: { all?: boolean; cursor?: string }, command: Command) => {
      const { profile, globals } = requireProfile(command);
      if (options.all && pages.length) throw invalid('give either page ids or --all, not both');
      if (!options.all && !pages.length) throw invalid('give the pages to mark as <page-id>[@<revision-id>], or --all');
      if (!options.all && options.cursor !== undefined) throw invalid('--cursor is only for --all');
      const target = { feedId: id, newCommand: 'feed mark-read' };
      if (options.all) {
        const request = preflight(FeedReadAllRequestSchema, { cursor: options.cursor });
        let body: FeedReadAllResponse;
        try {
          body = await authedFetch<FeedReadAllResponse>(profile, 'POST', `${feedPath(id)}/read-all`, { json: request });
        } catch (err) {
          reportFeedError(err, target);
        }
        renderFeedValue(body, () => markAllLines(id, body, options.cursor).join('\n'), globals);
        return;
      }
      const request = preflight(FeedReadRequestSchema, parseReadPages(pages));
      let body: FeedReadResponse;
      let lines: string[] = [];
      try {
        body = await authedFetch<FeedReadResponse>(profile, 'POST', `${feedPath(id)}/read`, { json: request });
        if (!globals.json) lines = await markedLines(profile, body);
      } catch (err) {
        reportFeedError(err, target);
      }
      renderFeedValue(body, lines.join('\n'), globals);
    });

  feed
    .command('notify <id>')
    .description("Show or change a feed's notifications: its Slack digest (owner only) and your own Crowi notification")
    .option('--crowi <on|off>', 'your own Crowi notification of this feed')
    .option('--slack <on|off>', 'the Slack digest')
    .option('--channel <name>', 'Slack channel, by name: public, or private with you and the Crowi app in it')
    .option('--timing <timing>', 'daily | weekly | on-update')
    .option('--time <HH:MM>', 'send time, read in --timezone')
    .option('--timezone <IANA>', 'time zone of --time (UTC until set)')
    .option('--content <content>', 'title-and-excerpt | title-only')
    .option('--page-scope <scope>', 'everyone | owner-readable')
    .addHelpText(
      'after',
      '\n--page-scope owner-readable sends every page the feed owner can read to everyone in the channel,\nincluding pages channel members cannot read. A send cannot be undone.',
    )
    .action(async (id: string, options: NotifyOptions, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const slackFlags = {
        enabled: choose('--slack', options.slack, ON_OFF),
        timing: choose('--timing', options.timing, { daily: 'daily', weekly: 'weekly', 'on-update': 'on_update' }),
        timeOfDay: options.time,
        timeZone: options.timezone,
        content: choose('--content', options.content, { 'title-and-excerpt': 'title_and_excerpt', 'title-only': 'title_only' }),
        pageScope: choose('--page-scope', options.pageScope, { everyone: 'everyone', 'owner-readable': 'owner_readable' }),
      };
      const changesSlack = options.channel !== undefined || Object.values(slackFlags).some((value) => value !== undefined);
      const crowi = choose('--crowi', options.crowi, ON_OFF);
      if (crowi !== undefined && changesSlack) throw invalid('change --crowi and the Slack settings in separate commands');
      if (options.channel?.trim() === '') throw invalid('--channel needs a channel name');
      const patch = preflight(UpdateFeedSlackNotificationRequestSchema, slackFlags);
      const target = { feedId: id, newCommand: 'feed notify' };

      if (crowi !== undefined) {
        let body: FeedNotificationCrowiResponse;
        try {
          body = await authedFetch<FeedNotificationCrowiResponse>(profile, 'PATCH', `${feedPath(id)}/notify/crowi`, { json: { enabled: crowi } });
        } catch (err) {
          reportFeedError(err, target);
        }
        renderFeedValue(body, `crowi notifications: ${onOff(body.enabled)}`, globals);
        return;
      }

      let body: FeedNotificationSettingsResponse;
      let notes: string[] = [];
      try {
        if (changesSlack) {
          const channel = options.channel === undefined ? undefined : await resolveSlackChannel(profile, id, options.channel);
          const timeZone = patch.enabled && patch.timeZone === undefined ? await firstOptInTimeZone(profile, id) : patch.timeZone;
          body = await authedFetch<FeedNotificationSettingsResponse>(profile, 'PATCH', `${feedPath(id)}/notify/slack`, {
            json: { ...patch, timeZone, ...(channel ? { channel: { id: channel.id } } : {}) },
          });
          if (channel && !channel.isMember) notes = [NOT_IN_CHANNEL_NOTE];
        } else {
          body = await authedFetch<FeedNotificationSettingsResponse>(profile, 'GET', `${feedPath(id)}/notify`);
        }
      } catch (err) {
        reportFeedError(err, target);
      }
      renderFeedValue(body, () => [...notifyLines(body), ...notes].join('\n'), globals);
    });

  withFormatOptions(withDefinitionOptions(feed.command('preview').description('Evaluate a definition without saving it')))
    .option('--limit <n>', 'max pages (1-100, default 50)')
    .option('--cursor <c>', 'continue from a previous nextCursor')
    .action(async (options: DefinitionOptions & OutputModeOptions & { limit?: string; cursor?: string }, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const mode = resolveFormat({ format: options.format, template: options.template, json: globals.json });
      const request = preflight(FeedPreviewRequestSchema, {
        definition: await requireDefinition(options),
        limit: options.limit === undefined ? undefined : Number(options.limit),
        cursor: options.cursor,
      });
      let body: FeedItemsResponse;
      try {
        body = await authedFetch<FeedItemsResponse>(profile, 'POST', '/feeds/preview', { json: request });
      } catch (err) {
        reportFeedError(err, { command: 'feed preview' });
      }
      warnDegraded(body.degraded);
      renderItems(body, mode, options.template);
      if (mode === 'human' && body.nextCursor) {
        process.stdout.write(`nextCursor: ${body.nextCursor} (repeat the command with --cursor)\n`);
      }
    });

  withAudienceOptions(withDefinitionOptions(feed.command('create').description('Save a feed')))
    .requiredOption('--name <name>', 'feed name')
    .option('--description <text>', 'feed description')
    .option('--visibility <visibility>', 'private | restricted | workspace (default private)')
    .addHelpText('after', SHARING_HELP)
    .action(async (options: DefinitionOptions & AudienceOptions & { name: string; description?: string; visibility?: string }, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const audience = buildAudience(options, options.visibility ?? 'private');
      const request = preflight(CreateFeedRequestSchema, {
        name: options.name,
        description: options.description,
        visibility: options.visibility,
        audience,
        definition: await requireDefinition(options),
      });
      let body: FeedResponse;
      try {
        body = await authedFetch<FeedResponse>(profile, 'POST', '/feeds', { json: request });
      } catch (err) {
        reportFeedError(err, { command: 'feed create' });
      }
      warnDegraded(body.feed.degraded);
      renderFeedValue(body, () => savedText('Created', body), globals);
    });

  withAudienceOptions(
    withDefinitionOptions(
      feed
        .command('edit <id>')
        .description(
          'Change a feed you own. What you do not give stays; any condition option replaces the whole definition, any share option the whole audience',
        ),
    ),
  )
    .option('--name <name>', 'new name')
    .option('--description <text>', 'new description')
    .option('--clear-description', 'remove the description')
    .option('--visibility <visibility>', 'private | restricted | workspace')
    .addHelpText(
      'after',
      `\nConditions are not merged: give every condition the feed should keep, or edit the definition "crowi feed show" prints\nand pass it with --file. A condition hidden from you is lost when you replace the definition.\nThe audience is not merged either: give every user and role it should keep. A role hidden from you is lost.\n${SHARING_HELP}`,
    )
    .action(
      async (
        id: string,
        options: DefinitionOptions & AudienceOptions & { name?: string; description?: string; clearDescription?: boolean; visibility?: string },
        command: Command,
      ) => {
        const { profile, globals } = requireProfile(command);
        if (options.clearDescription && options.description !== undefined) {
          throw invalid('choose only one of --description or --clear-description');
        }
        const audience = buildAudience(options, options.visibility);
        const request = preflight(UpdateFeedRequestSchema, {
          name: options.name,
          description: options.clearDescription ? null : options.description,
          visibility: options.visibility,
          audience,
          definition: await readDefinition(options),
        });
        let body: FeedResponse;
        try {
          body = await authedFetch<FeedResponse>(profile, 'PATCH', feedPath(id), { json: request });
        } catch (err) {
          reportFeedError(err, { feedId: id });
        }
        warnDegraded(body.feed.degraded);
        renderFeedValue(body, () => savedText('Updated', body), globals);
      },
    );

  feed
    .command('delete <id>')
    .description('Delete a feed you own')
    .action(async (id: string, _options: unknown, command: Command) => {
      const { profile, globals } = requireProfile(command);
      let body: { ok: true };
      try {
        body = await authedFetch<{ ok: true }>(profile, 'DELETE', feedPath(id));
      } catch (err) {
        reportFeedError(err, { feedId: id });
      }
      renderFeedValue(body, `Deleted feed ${id}.`, globals);
    });

  feed
    .command('schema')
    .description('Print the definition grammar, limits and available conditions of this server')
    .action(async (_options: unknown, command: Command) => {
      const { profile, globals } = requireProfile(command);
      let body: FeedSchemaResponse;
      try {
        body = await authedFetch<FeedSchemaResponse>(profile, 'GET', '/feeds/schema');
      } catch (err) {
        reportFeedError(err, { command: 'feed schema' });
      }
      renderFeedValue(body, undefined, globals);
    });
}
