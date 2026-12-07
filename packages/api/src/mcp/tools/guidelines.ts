/**
 * `crowi_get_wiki_guidelines` — re-read the wiki's page-organization
 * guidelines (`GET /wiki-guidelines`). The same text is in the `initialize`
 * instructions; the tool exists for clients that mid-conversation want the
 * current value.
 */
import { formatWikiGuidelinesBlock } from 'src/util/wiki-guidelines';

import { okResult } from '../result';
import type { ToolDescriptor } from '../server';

export const GUIDELINES_DESCRIPTION_NOTE =
  "Follow this wiki's page-organization policy when choosing the path. If the policy is not already in your instructions, call crowi_get_wiki_guidelines before choosing a path.";

export const guidelinesTools: ToolDescriptor[] = [
  {
    name: 'crowi_get_wiki_guidelines',
    description:
      "Get this wiki's page-organization policy (where and under what names pages go, stock vs. flow pages, page-name language), set by the administrators. Read it before choosing a path for a new or renamed page.",
    method: 'GET',
    path: '/wiki-guidelines',
    schema: {},
    kind: 'query',
    scope: 'pages:read',
    resultMapper: (body) => {
      const { guidelines, source } = body as { guidelines: string; source: 'default' | 'custom' };
      return okResult(formatWikiGuidelinesBlock(guidelines), { guidelines, source });
    },
  },
];
