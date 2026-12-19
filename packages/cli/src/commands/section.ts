import { GetPageSectionRequestSchema, tocLabel } from '@crowi/api-contract';
import type { Command } from 'commander';

import { authedFetch, CliError, EXIT } from '../lib/http';
import { render } from '../lib/output';
import { toPageQuery } from '../lib/page-ref';
import { requireProfile } from './_shared';
import { readReferenceFromStdin } from './get';

/** The `GET /api/pages/section` response (GetPageSectionResponseSchema). */
interface SectionResponse {
  section: {
    pageId: string;
    path: string;
    revisionId: string;
    anchorId: string;
    level: number;
    text: string;
    body: string;
  };
}

/** `crowi section <path-or-id> <anchor>` — print one section of a markdown page, the anchorId coming from `crowi toc`. */
export function registerSection(program: Command): void {
  program
    .command('section <path-or-id> <anchor>')
    .description('Print one section of a markdown page: the heading `crowi toc` listed under <anchor>, and everything under it')
    .option('--revision <id>', 'read a specific revision instead of the latest')
    .action(async (pathOrId: string, anchor: string, options: { revision?: string }, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const reference = pathOrId === '-' ? await readReferenceFromStdin() : pathOrId;

      const parsed = GetPageSectionRequestSchema.safeParse({ ...toPageQuery(reference, options.revision), anchor });
      if (!parsed.success) {
        throw new CliError(`invalid section request: ${parsed.error.issues.map((i) => i.message).join('; ')}`, { exitCode: EXIT.INVALID });
      }

      const { section } = await authedFetch<SectionResponse>(profile, 'GET', '/pages/section', { query: parsed.data });
      render(
        {
          path: section.path,
          pageId: section.pageId,
          revisionId: section.revisionId,
          anchorId: section.anchorId,
          level: section.level,
          text: tocLabel(section.text),
          body: section.body,
        },
        section.body,
        globals,
      );
    });
}
