import { z } from '@hono/zod-openapi';
import { PagePermissionLevelSchema } from './admin/roles';

/** What the caller's own credential may do on a Page right now. A `true` is an access-condition hint, not a guarantee the request succeeds. */
export const PageOperationsSchema = z.object({
  readContent: z.boolean(),
  addComment: z.boolean(),
  editContent: z.boolean(),
  revertRevision: z.boolean(),
  writeAttachments: z.boolean(),
  changePolicy: z.boolean(),
});
export type PageOperations = z.infer<typeof PageOperationsSchema>;

/**
 * The caller's access to a Page. `accountLevel` is the account's own level before the credential's scopes apply;
 * `effectiveLevel` is the highest level at or below it that the credential's scopes cover; `operations` are the
 * operations the credential may attempt. Where a response carries this as `null`, access could not be evaluated:
 * null means unknown, and is neither permission nor denial.
 */
export const PageCallerAccessSchema = z.object({
  authorityMode: z.literal('model'),
  accountLevel: PagePermissionLevelSchema,
  effectiveLevel: PagePermissionLevelSchema,
  operations: PageOperationsSchema,
});
export type PageCallerAccess = z.infer<typeof PageCallerAccessSchema>;
