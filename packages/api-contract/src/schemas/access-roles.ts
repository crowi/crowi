import { z } from '@hono/zod-openapi';
import { NamedRoleSchema } from './me';
import { RoleSchema } from './admin/roles';

/**
 * Wire shapes of the read-only Role routes under `/access-roles`, for an active admin holding the `roles:read`
 * scope. The list, usage and members responses are the admin schemas; only the shapes below are new. Ids are
 * lowercase ObjectId hex and every query is strict, so a malformed id or an unknown key is a 400 before any handler.
 */

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);

/** Exclusive-`after` cursor paging shared by list / usage / members: 1..200 per page. */
export const AccessCursorQuerySchema = z.strictObject({
  after: ObjectIdHexSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type AccessCursorQuery = z.infer<typeof AccessCursorQuerySchema>;

export const AccessRoleIdParamSchema = z.object({ roleId: ObjectIdHexSchema });
export const AccessUserIdParamSchema = z.object({ userId: ObjectIdHexSchema });

export const AccessRoleResponseSchema = z.object({ role: RoleSchema });
export type AccessRoleResponse = z.infer<typeof AccessRoleResponseSchema>;

/** A user's explicit Roles and the implicit `everyone` Role. No email is returned. */
export const AccessUserRolesResponseSchema = z.object({
  userId: ObjectIdHexSchema,
  roles: z.array(NamedRoleSchema),
  implicitRoles: z.array(NamedRoleSchema),
});
export type AccessUserRolesResponse = z.infer<typeof AccessUserRolesResponseSchema>;
