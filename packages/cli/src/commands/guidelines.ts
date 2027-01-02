import type { WikiGuidelinesResponse } from '@crowi/api-contract';
import type { Command } from 'commander';

import { authedFetch } from '../lib/http';
import { render } from '../lib/output';
import { requireProfile } from './_shared';

/**
 * `crowi guidelines` — print the wiki's page-organization guidelines
 * (`GET /api/wiki-guidelines`, `pages:read`). A Markdown text for humans and
 * AI agents alike; `--json` gives `{ guidelines, source }`. A server too old
 * to have the route answers 404, which the shared HTTP layer maps to exit 4.
 */
export function registerGuidelines(program: Command): void {
  program
    .command('guidelines')
    .description("Show the wiki's page-organization guidelines")
    .action(async (_options: unknown, command: Command) => {
      const { profile, globals } = requireProfile(command);
      const body = await authedFetch<Partial<WikiGuidelinesResponse>>(profile, 'GET', '/wiki-guidelines');
      const guidelines = typeof body.guidelines === 'string' ? body.guidelines : '';
      render({ guidelines, source: body.source ?? 'default' }, () => guidelines, globals);
    });
}
