import { z } from '@hono/zod-openapi';

/** A reader's own read state of one page. */
export const PageReadRequestSchema = z
  .object({
    page_id: z.string(),
    revision_id: z.string().optional().describe('The revision the screen showed. Nothing is recorded unless it is still the current one.'),
  })
  .strict();
export type PageReadRequest = z.infer<typeof PageReadRequestSchema>;

export const PageReadResponseSchema = z.object({
  pageId: z.string(),
  marked: z.boolean(),
  revisionId: z.string().nullable().describe('The current revision of the page.'),
  previousRevisionId: z.string().nullable().describe('The revision the caller had read before this call.'),
  readAt: z.string().datetime().nullable(),
});
export type PageReadResponse = z.infer<typeof PageReadResponseSchema>;

export const PageUnreadRequestSchema = z.object({ page_id: z.string() }).strict();
export type PageUnreadRequest = z.infer<typeof PageUnreadRequestSchema>;

export const PageUnreadResponseSchema = z.object({
  pageId: z.string(),
  previousRevisionId: z.string().nullable(),
});
export type PageUnreadResponse = z.infer<typeof PageUnreadResponseSchema>;
