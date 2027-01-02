/**
 * `GET /pages/{page_id}/changes` — what changed between an earlier Revision of a
 * Page and its current one, as rendered mdast blocks rather than source text.
 */
import { z } from '@hono/zod-openapi';

/** mdast node types that mark inserted / deleted content inside `marked`; `data.hName` renders them as `ins` / `del`. */
export const CHANGE_VIEW_INS_NODE_TYPE = 'crowiChangeIns';
export const CHANGE_VIEW_DEL_NODE_TYPE = 'crowiChangeDel';

export const ChangeViewModeSchema = z.enum(['changes', 'full']);
export type ChangeViewMode = z.infer<typeof ChangeViewModeSchema>;

export const ChangeViewReasonSchema = z.enum(['no_change', 'base_unavailable', 'not_markdown', 'ast_unavailable', 'too_large', 'pair_limit', 'timeout']);
export type ChangeViewReason = z.infer<typeof ChangeViewReasonSchema>;

export const ChangeViewBlockSchema = z.object({
  kind: z.enum(['unchanged', 'added', 'changed', 'deleted']),
  // Bare mdast block nodes, declared loosely for the same reason as `RenderedAstValueSchema`.
  node: z.unknown().optional(),
  marked: z.unknown().optional(),
  previous: z.unknown().optional(),
  inline: z.boolean(),
});
export type ChangeViewBlock = z.infer<typeof ChangeViewBlockSchema>;

export const PageChangeViewResponseSchema = z
  .object({
    page_id: z.string(),
    current_revision_id: z.string(),
    base_revision_id: z.string(),
    renderer_version: z.string(),
    mode: ChangeViewModeSchema,
    reason: ChangeViewReasonSchema.nullable(),
    blocks: z.array(ChangeViewBlockSchema),
    changed_blocks: z.number().int().nonnegative(),
  })
  .openapi('PageChangeViewResponse');
export type PageChangeViewResponse = z.infer<typeof PageChangeViewResponseSchema>;

export const GetPageChangesQuerySchema = z.object({
  base_revision_id: z.string().min(1),
});
