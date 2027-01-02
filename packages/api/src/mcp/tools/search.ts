/**
 * RFC-0011 §8 — search tool catalog.
 *
 * `crowi_search_pages` dispatches to `GET /search` and returns a compact
 * `path — snippet` summary as text plus the full hit array as
 * `structuredContent` (RFC-0011 §9).
 */
import { SearchPagesRequestSchema } from '@crowi/api-contract';
import { okResult, okUntrustedResult } from '../result';
import type { ToolDescriptor } from '../server';

type Json = Record<string, unknown>;

/**
 * RFC-0011 §10.7 — a hit's snippet is a body excerpt and its path is a
 * user-chosen name, so both carry the same injection risk as a page body. The
 * hit lines are fenced together under one notice; only the
 * count stays outside. The `structuredContent.data` array is left raw but
 * flagged `trust: 'untrusted'` (parallel to `okResultWithBody`'s raw +
 * flagged `structuredContent.body`).
 */
export const mapSearchResult = (body: unknown) => {
  const env = body as { data?: Array<Json>; meta?: Json };
  const data = env.data ?? [];
  const lines = data.map((hit) => {
    const line = `- ${String(hit.path)}`;
    const snippet = typeof hit.snippet === 'string' ? hit.snippet.replace(/\s+/g, ' ').trim() : '';
    return snippet ? `${line} — ${snippet}` : line;
  });
  const total = (env.meta as { total?: number } | undefined)?.total ?? data.length;
  if (data.length === 0) return okResult('No matching pages.', { data, trust: 'untrusted', meta: env.meta });
  return okUntrustedResult(`${total} match(es) (showing ${data.length}):\n`, lines.join('\n'), { data, meta: env.meta });
};

export const searchTools: ToolDescriptor[] = [
  {
    name: 'crowi_search_pages',
    description:
      'Full-text search the wiki for pages matching `q`. Optionally scope with `tree` (path prefix) or `type` (portal/public/user). Returns matching page paths with snippets. Each `data[].page.access` is what this token may do on that page (null: unknown, neither permission nor denial).',
    method: 'GET',
    path: '/search',
    schema: SearchPagesRequestSchema.omit({ preview: true }).shape,
    kind: 'query',
    scope: 'pages:read',
    resultMapper: mapSearchResult,
  },
];
