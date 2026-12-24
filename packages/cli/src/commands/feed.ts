import {
  CreateFeedRequestSchema,
  type Feed,
  FeedItemsRequestSchema,
  type FeedItemsResponse,
  type FeedListResponse,
  FeedPreviewRequestSchema,
  type FeedResponse,
  type FeedSchemaResponse,
  type FeedSummary,
  feedValidationDetails,
  ListFeedsRequestSchema,
  UpdateFeedRequestSchema,
} from '@crowi/api-contract';
import type { Command } from 'commander';

import { resolveBody } from '../lib/body-input';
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
 * the caller cannot see, the others can only get it from a server without feed routes.
 */
export function reportFeedError(err: unknown, target: { feedId: string } | { command: string }): never {
  if (err instanceof CliError && err.status === 404) {
    if ('feedId' in target) {
      throw new CliError(`feed not found: ${target.feedId}`, { exitCode: EXIT.NOT_FOUND, apiCode: err.apiCode, status: err.status });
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
A workspace feed shows its name, description, path values, usernames and keyword to every active user.
Role names are shown only to readers who can select those roles; other role entries are hidden and may be
only partially evaluated. Each reader sees only pages they can read, and may infer role membership from the
authors of matching pages. "crowi feed schema" lists the roles you can select: without roles:read, only your
own, so a role saved on the Web can be hidden from you. --author-role needs page access policies.`;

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
  `createdAt: ${feed.createdAt}`,
  `updatedAt: ${feed.updatedAt}`,
  `definition: ${printableJson(feed.definition)}`,
];

const savedText = (verb: string, { feed, notice }: FeedResponse): string =>
  [`${verb} feed ${feed.id} (${feed.visibility}): ${feed.name}`, ...(notice ? [notice] : [])].join('\n');

/** Item rows as `read` and `preview` print them. */
function renderItems(body: FeedItemsResponse, mode: ReturnType<typeof resolveFormat>, template: string | undefined): void {
  const items = body.items as ListedPage[];
  renderRecords(body, mode === 'table' ? items.map(toPageDisplayRow) : items, mode, {
    template,
    columns: PAGE_DISPLAY_COLUMNS,
    emptyHuman: 'No matching pages.',
    humanLine: (record) => {
      const row = toPageDisplayRow(record as ListedPage);
      return `${row.path}  ${row.updatedAt}  ${row.lastUpdateUser}`;
    },
  });
}

/**
 * `crowi feed …` — saved feeds (RFC-0027). Reading needs `feeds:read` (items also `pages:read`), changing needs
 * `feeds:write`; none of the feed scopes is in the default login scope.
 */
export function registerFeed(program: Command): void {
  const feed = program.command('feed').description('Work with saved feeds (needs feeds:read / feeds:write)');

  withFormatOptions(feed.command('list').description('List your own and workspace feeds'))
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
    .option('--limit <n>', 'max pages (1-100, default 50)')
    .addHelpText('after', '\nTo poll: follow the Continue line with the same --since until there is none, then store the Newest value of the first page.')
    .action(async (id: string, options: OutputModeOptions & { since?: string; cursor?: string; limit?: string }, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const mode = resolveFormat({ format: options.format, template: options.template, json: globals.json });
      const query = preflight(FeedItemsRequestSchema, { since: options.since, cursor: options.cursor, limit: options.limit });
      let body: FeedItemsResponse;
      try {
        body = await authedFetch<FeedItemsResponse>(profile, 'GET', `${feedPath(id)}/items`, { query });
      } catch (err) {
        reportFeedError(err, { feedId: id });
      }
      warnDegraded(body.degraded);
      renderItems(body, mode, options.template);
      if (mode !== 'human') return;
      if (body.nextCursor) {
        const since = options.since ? ` --since ${options.since}` : '';
        process.stdout.write(`Continue: crowi feed read ${id}${since} --cursor ${body.nextCursor}\n`);
      }
      if (body.newestCursor) process.stdout.write(`Newest: ${body.newestCursor}\n`);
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

  withDefinitionOptions(feed.command('create').description('Save a feed'))
    .requiredOption('--name <name>', 'feed name')
    .option('--description <text>', 'feed description')
    .option('--visibility <visibility>', 'private | workspace (default private)')
    .addHelpText('after', SHARING_HELP)
    .action(async (options: DefinitionOptions & { name: string; description?: string; visibility?: string }, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const request = preflight(CreateFeedRequestSchema, {
        name: options.name,
        description: options.description,
        visibility: options.visibility,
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

  withDefinitionOptions(
    feed
      .command('edit <id>')
      .description('Change a feed you own. The name, description and visibility you do not give stay; any condition option replaces the whole definition'),
  )
    .option('--name <name>', 'new name')
    .option('--description <text>', 'new description')
    .option('--clear-description', 'remove the description')
    .option('--visibility <visibility>', 'private | workspace')
    .addHelpText(
      'after',
      `\nConditions are not merged: give every condition the feed should keep, or edit the definition "crowi feed show" prints\nand pass it with --file. A condition hidden from you is lost when you replace the definition.\n${SHARING_HELP}`,
    )
    .action(
      async (
        id: string,
        options: DefinitionOptions & { name?: string; description?: string; clearDescription?: boolean; visibility?: string },
        command: Command,
      ) => {
        const { profile, globals } = requireProfile(command);
        if (options.clearDescription && options.description !== undefined) {
          throw invalid('choose only one of --description or --clear-description');
        }
        const request = preflight(UpdateFeedRequestSchema, {
          name: options.name,
          description: options.clearDescription ? null : options.description,
          visibility: options.visibility,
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
