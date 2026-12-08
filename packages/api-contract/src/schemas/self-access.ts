import { z } from '@hono/zod-openapi';
import { PagePermissionLevelSchema } from './admin/roles';
import { NamedRoleSchema } from './me';
import { PageOperationsSchema } from './page-caller-access';

/**
 * The caller's own access overview (`GET /access/me`): the Roles the caller holds, the caller's level at the Wiki
 * default, and the readable Page policies that name the caller or one of the caller's Roles. Ids are lowercase
 * ObjectId hex. Nothing of another user, a hidden Page, or a member count is part of this shape.
 */

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);

/** `after` (an exclusive policy-id cursor) and `limit` (1..200, default 100). Unknown keys are refused. */
export const SelfAccessQuerySchema = z.strictObject({
  after: ObjectIdHexSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type SelfAccessQuery = z.infer<typeof SelfAccessQuerySchema>;

/** A policy binding that applies to the caller: one of the caller's Roles, or the caller. `bindingLevel` is the stored level. */
export const SelfBindingSchema = z.discriminatedUnion('principalType', [
  z.strictObject({ principalType: z.literal('role'), principalId: ObjectIdHexSchema, bindingLevel: PagePermissionLevelSchema }),
  z.strictObject({ principalType: z.literal('user'), principalId: ObjectIdHexSchema, bindingLevel: PagePermissionLevelSchema }),
]);
export type SelfBinding = z.infer<typeof SelfBindingSchema>;

/** The Wiki default (root) scope. `createPage` is a necessary condition for creating under the root, not a guarantee. */
export const SelfRootAccessSchema = z.strictObject({
  scope: z.literal('root'),
  bindings: z.array(SelfBindingSchema),
  accountLevel: PagePermissionLevelSchema,
  effectiveLevel: PagePermissionLevelSchema,
  operations: z.strictObject({ createPage: z.boolean() }),
});
export type SelfRootAccess = z.infer<typeof SelfRootAccessSchema>;

/** One readable Page that anchors a policy. The levels describe that anchor Page, not the Pages beneath it. */
export const SelfPolicyAccessSchema = z.strictObject({
  policyId: ObjectIdHexSchema,
  anchor: z.strictObject({ pageId: ObjectIdHexSchema, path: z.string() }),
  bindings: z.array(SelfBindingSchema),
  accountLevel: PagePermissionLevelSchema,
  effectiveLevel: PagePermissionLevelSchema,
  operations: PageOperationsSchema,
});
export type SelfPolicyAccess = z.infer<typeof SelfPolicyAccessSchema>;

export const SelfAccessResponseSchema = z.strictObject({
  authorityMode: z.literal('model'),
  roles: z.array(NamedRoleSchema),
  implicitRoles: z.array(NamedRoleSchema),
  root: SelfRootAccessSchema,
  policies: z.array(SelfPolicyAccessSchema),
  /** Pass as `after` for the following page; null at the end. */
  next: ObjectIdHexSchema.nullable(),
});
export type SelfAccessResponse = z.infer<typeof SelfAccessResponseSchema>;

/** The access information could not be evaluated safely right now. Nothing partial is returned. */
export const SelfAccessUnavailableErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.literal('AUTHORIZATION_UNAVAILABLE'),
    message: z.literal('Access information is temporarily unavailable'),
  }),
});
export type SelfAccessUnavailableError = z.infer<typeof SelfAccessUnavailableErrorSchema>;
