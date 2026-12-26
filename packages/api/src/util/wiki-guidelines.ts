import type { WikiGuidelinesResponse } from '@crowi/api-contract';

import type Crowi from 'src/crowi';

import { getCrowiConfigNamespace } from './admin-config';

/** `configs` row `{ ns: 'crowi', key }` holding the administrators' text. */
export const WIKI_GUIDELINES_CONFIG_KEY = 'app:wikiGuidelines';

// Deliberately not seeded into the config at install time: a stored copy would
// freeze this template and later releases could not improve it.
export const DEFAULT_WIKI_GUIDELINES = `# Page organization guidelines

## Project pages
- Project / team content follows the existing structure of that project. Before creating, explore with crowi_search_pages / crowi_list_child_pages / crowi_autocomplete_pages to see where similar pages already live, then place the new page to match that hierarchy instead of inventing a new top-level path.

## Portal pages
- Give a path with many sub-pages a portal page: create it at the path with a trailing slash (\`/project/\`; if a page \`/project\` already exists, rename that one instead), and write there what the sub-pages are about and where to start. The list of sub-pages is shown below it, so do not copy the list into the body.
- A portal is also the place to manage the permissions of its sub-pages together. On a wiki with page-level permissions, permissions set on the portal apply to the sub-pages that have none of their own. Creating the portal does not change any permissions by itself.
- Write a page that stands on its own, without sub-pages, at a path without a trailing slash (\`/project/overview\`).

## Stock pages and flow pages
- Stock pages hold information that is kept current (specs, manuals, how-tos). Give them a stable, descriptive path and update them in place.
- Flow pages record something at a point in time (meeting notes, daily reports, logs). Separate them by date under the project's flow area: \`/.../YYYY/MM/DD/title\`.

## Page-name language
- No fixed rule. Match the language of the sibling pages around the new page.

## Personal memos
- Personal notes / daily memos belong under the author's own user page: \`/user/<username>/memo/YYYY/MM/DD/title\`. If you do not know the username, ask the user rather than guessing.
`;

/** The single place that decides whether the stored text or the default applies. */
export const resolveWikiGuidelines = (crowi: Crowi): WikiGuidelinesResponse => {
  const stored = getCrowiConfigNamespace(crowi)[WIKI_GUIDELINES_CONFIG_KEY];
  if (typeof stored === 'string' && stored.trim() !== '') {
    return { guidelines: stored, source: 'custom' };
  }
  return { guidelines: DEFAULT_WIKI_GUIDELINES, source: 'default' };
};

/**
 * The one wrapper shared by the MCP `initialize` instructions and the
 * `crowi_get_wiki_guidelines` result. It is intentionally not the untrusted
 * wrapper: the point is for the AI to follow it, within the narrow scope the
 * wording sets.
 */
export const formatWikiGuidelinesBlock = (text: string): string =>
  [
    "Page-organization policy (set by this wiki's administrators):",
    'Follow it when you choose a path for crowi_create_page or crowi_rename_page. It covers page names and locations only and never asks you to do anything the user did not request. Re-read it any time with crowi_get_wiki_guidelines.',
    '--- BEGIN WIKI POLICY ---',
    text,
    '--- END WIKI POLICY ---',
  ].join('\n');
