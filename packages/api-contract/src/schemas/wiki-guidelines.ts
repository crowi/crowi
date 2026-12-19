import { z } from '@hono/zod-openapi';

/**
 * Upper bound of the wiki guidelines text, counted as a JavaScript string
 * length (UTF-16 code units). The web form counts with `.length` too, so a
 * value that passes the form also passes the server.
 */
export const WIKI_GUIDELINES_MAX_LENGTH = 8000;

/**
 * The effective page-organization guidelines. `source` is `'default'` when the
 * administrators have not saved a text (the built-in template applies) and
 * `'custom'` when their own text is in effect.
 */
export const WikiGuidelinesResponseSchema = z.object({
  guidelines: z.string(),
  source: z.enum(['default', 'custom']),
});
export type WikiGuidelinesResponse = z.infer<typeof WikiGuidelinesResponseSchema>;

/** Request body for PUT /admin/wiki-guidelines. An empty / blank / default-equal text resets to the default. */
export const UpdateWikiGuidelinesRequestSchema = z.object({
  guidelines: z.string().max(WIKI_GUIDELINES_MAX_LENGTH),
});
export type UpdateWikiGuidelinesRequest = z.infer<typeof UpdateWikiGuidelinesRequestSchema>;
