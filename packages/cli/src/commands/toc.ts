import { formatTocLine, GetPageRequestSchema, type TocEntryResponse, tocLabel } from '@crowi/api-contract';
import type { Command } from 'commander';

import { authedFetch, CliError, EXIT } from '../lib/http';
import { render } from '../lib/output';
import { toPageQuery } from '../lib/page-ref';
import { requireProfile } from './_shared';
import { readReferenceFromStdin } from './get';

/** The parts of the `GET /api/pages` response `toc` reads. */
interface TocPageResponse {
  page?: {
    _id?: string;
    path?: string;
    contentType?: string;
    revision?: {
      _id?: string;
      contentType?: string;
      meta?: { toc?: TocEntryResponse[] };
    };
  };
}

/** `crowi toc <path-or-id>` — list a markdown page's headings, one `<anchorId>\t<#...> <text>` line each. */
export function registerToc(program: Command): void {
  program
    .command('toc <path-or-id>')
    .description('List the headings of a markdown page: anchorId, depth and text (feed an anchorId to `crowi section`)')
    .option('--revision <id>', 'read the headings of a specific revision instead of the latest')
    .action(async (pathOrId: string, options: { revision?: string }, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const reference = pathOrId === '-' ? await readReferenceFromStdin() : pathOrId;

      const parsed = GetPageRequestSchema.safeParse(toPageQuery(reference, options.revision));
      if (!parsed.success) {
        throw new CliError(`invalid page reference: ${parsed.error.issues.map((i) => i.message).join('; ')}`, { exitCode: EXIT.INVALID });
      }

      const body = await authedFetch<TocPageResponse>(profile, 'GET', '/pages', { query: parsed.data });
      const page = body.page ?? {};
      // The selected revision's own kind decides, as in `get`; the page-level kind is only the fallback.
      const contentType = page.revision?.contentType ?? page.contentType ?? 'markdown';
      if (contentType !== 'markdown') {
        throw new CliError('toc is not available for an artifact (HTML) page', { exitCode: EXIT.INVALID });
      }

      const entries = page.revision?.meta?.toc ?? [];
      if (globals.json) {
        render(
          {
            path: page.path,
            pageId: page._id,
            revisionId: page.revision?._id,
            toc: entries.map((entry) => ({ level: entry.level, text: tocLabel(entry.text), anchorId: entry.anchorId })),
          },
          undefined,
          globals,
        );
        return;
      }
      if (entries.length > 0) process.stdout.write(`${entries.map(formatTocLine).join('\n')}\n`);
    });
}
