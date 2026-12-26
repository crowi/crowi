import {
  LIST_PAGES_PREFIX_LIMIT,
  ListPageChildrenRequestSchema,
  type ListPagesRequest,
  ListPagesRequestSchema,
  type ListPagesResponse,
} from '@crowi/api-contract';
import type { Command } from 'commander';

import { maybeWarnVersionSkew } from '../lib/capability';
import type { Profile } from '../lib/config';
import { renderRecords, resolveFormat } from '../lib/format';
import { authedFetch, CliError, EXIT } from '../lib/http';
import { normalisePath } from '../lib/page-ref';
import { markNoSkewProbe } from '../lib/skew';
import { type ListedPage, requireProfile, toPageDisplayRow } from './_shared';

/** One child segment in the `GET /api/pages/children` response. */
interface ChildSegment {
  segment?: string;
  path?: string;
  isPage?: boolean;
  hasPortal?: boolean;
  count?: number;
}

/**
 * The `GET /api/pages/children` response (ListPageChildrenResponseSchema).
 * Parsed leniently — only the fields the CLI renders are declared.
 */
interface ListChildrenResponse {
  children?: ChildSegment[];
}

/** Format one child segment as a human row (dir → trailing slash). */
function childHumanLine(child: ChildSegment): string {
  const isDir = child.hasPortal || (child.count ?? 0) > 0;
  const display = child.path ?? child.segment ?? '(unknown)';
  if (isDir && !display.endsWith('/')) {
    return `${display}/`;
  }
  if (!isDir && child.isPage) {
    return display.replace(/\/$/, '');
  }
  return display;
}

type ListResponse = Omit<Partial<ListPagesResponse>, 'pages'> & { pages?: ListedPage[] };

const RECURSIVE_PAGE_SIZE = LIST_PAGES_PREFIX_LIMIT.max;
const RECURSIVE_COLUMNS = ['path', 'updatedAt', 'lastUpdateUser', 'backlinkCount'];

/** `--recursive` reads the positional as a literal prefix: `/team` and `/team/` both mean what is under `/team/`. */
function recursivePrefix(path: string | undefined): string {
  if (path === '') {
    throw new CliError('path must not be empty', { exitCode: EXIT.INVALID });
  }
  const normalised = normalisePath(path ?? '/');
  return normalised.endsWith('/') ? normalised : `${normalised}/`;
}

/**
 * Every page under `prefix`, `RECURSIVE_PAGE_SIZE` at a time in path order. The listing is live, so a page saved or
 * moved during the walk can repeat (dropped by id) or be skipped.
 */
async function walkSubtree(profile: Profile, query: ListPagesRequest, prefix: string): Promise<{ pages: ListedPage[]; total: number }> {
  const seen = new Set<string>();
  const pages: ListedPage[] = [];
  let offset = 0;
  let total = 0;
  for (;;) {
    const body = await authedFetch<ListResponse>(profile, 'GET', '/pages/list', {
      query: { path_prefix: prefix, limit: query.limit, offset, sort: query.sort, order: query.order },
    });
    if (body?.appliedPathPrefix !== prefix) {
      throw new CliError('server did not confirm literal prefix filtering; upgrade Crowi and retry', { exitCode: EXIT.UNAVAILABLE });
    }
    const batch = body.pages ?? [];
    if (!Array.isArray(batch) || batch.some((page) => page === null || typeof page !== 'object')) {
      throw new CliError('unexpected response from server: "pages" is not a list of rows');
    }
    for (const page of batch) {
      if (page._id !== undefined && seen.has(page._id)) continue;
      if (page._id !== undefined) seen.add(page._id);
      pages.push(page);
    }
    offset += batch.length;
    total = body.total ?? total;
    if (batch.length === 0 || offset >= total) return { pages, total };
  }
}

/**
 * `crowi ls [path]` — list the immediate child pages/segments under a
 * portal path via `GET /api/pages/children` (`pages:read`, in the
 * default login scope). Defaults to `/` (top level). Prints one path per
 * row (trailing slash for directories/portals); `--json` emits the raw
 * response. `--recursive` instead lists every page under the path as a
 * flat list via `GET /api/pages/list?path_prefix=`.
 */
export function registerLs(program: Command): void {
  // Arguments are validated before any network traffic, so this command runs the version probe itself.
  const command = markNoSkewProbe(program.command('ls [path]'));
  command
    .description('List child pages under a path (defaults to the top level)')
    .addHelpText(
      'after',
      `
With --recursive, every page under the path is listed, flat and in path order. A trailing / is added to the
path (/team and /team/ are the same) and matching is case-sensitive, so /teamwork and /Team are not included;
the portal page /team/ itself is. The list is live: a page saved or moved while it is being read can be skipped.

Examples:
  crowi ls /team/
  crowi ls --recursive /team
  crowi ls --recursive /team/ --json

For recently updated pages, use crowi recent.`,
    )
    .option('--recursive', 'list every page under the path, not only its children')
    .option('--format <mode>', 'output format: human | table | template | json')
    .option('--template <tpl>', "row template with {{field}} placeholders, e.g. '{{path}}\\t{{count}}'")
    .action(async (path: string | undefined, options: { recursive?: boolean; format?: string; template?: string }, cmd: Command) => {
      const { profile, globals } = requireProfile(cmd);
      const mode = resolveFormat({ format: options.format, template: options.template, json: globals.json });
      const probe = () => maybeWarnVersionSkew({ profile: globals.profile, url: globals.url, token: globals.token });

      if (options.recursive) {
        const prefix = recursivePrefix(path);
        const parsed = ListPagesRequestSchema.safeParse({ path_prefix: prefix, limit: RECURSIVE_PAGE_SIZE, offset: 0, sort: 'path', order: 'asc' });
        if (!parsed.success) {
          throw new CliError(`invalid path: ${parsed.error.issues.map((i) => i.message).join('; ')}`, { exitCode: EXIT.INVALID });
        }
        await probe();
        const { pages, total } = await walkSubtree(profile, parsed.data, prefix);
        renderRecords({ pages, total, appliedPathPrefix: prefix }, mode === 'table' ? pages.map(toPageDisplayRow) : pages, mode, {
          template: options.template,
          columns: RECURSIVE_COLUMNS,
          emptyHuman: '(no pages)',
          humanLine: (record) => toPageDisplayRow(record as ListedPage).path,
        });
        return;
      }

      // Default to the top level; add a leading slash to bare paths.
      const normalised = normalisePath(path ?? '/');

      const parsed = ListPageChildrenRequestSchema.safeParse({ path: normalised });
      if (!parsed.success) {
        throw new CliError(`invalid path: ${parsed.error.issues.map((i) => i.message).join('; ')}`, {
          exitCode: EXIT.INVALID,
        });
      }

      await probe();
      const body = await authedFetch<ListChildrenResponse>(profile, 'GET', '/pages/children', {
        query: parsed.data,
      });

      const children = body.children ?? [];
      renderRecords(body, children, mode, {
        template: options.template,
        columns: ['path', 'isPage', 'hasPortal', 'count'],
        emptyHuman: '(no child pages)',
        humanLine: (record) => childHumanLine(record as ChildSegment),
      });
    });
}
