import { z } from '@hono/zod-openapi';

/**
 * The request of a policy restore: the operation whose page-policy change is to be undone. The plan, its preview, the
 * error envelope (OPERATION_NOT_FOUND / RESTORE_CONFLICT / RESTORE_UNAVAILABLE and the restore blocker variant) and the
 * `Idempotency-Key` header are those of `access-change-plans`. Strict, so an unknown field is a 400.
 */
export const RestorePolicyRequestSchema = z.strictObject({
  operationId: z.string().regex(/^[0-9a-f]{24}$/),
});
export type RestorePolicyRequest = z.infer<typeof RestorePolicyRequestSchema>;
