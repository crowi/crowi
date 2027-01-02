import { z } from '@hono/zod-openapi';

/**
 * Wire shapes of the Role administration routes (`/admin/roles`). Ids are lowercase ObjectId hex, dates
 * are ISO strings. Every mutation is an idempotent operation keyed by the `Idempotency-Key` header: the
 * first response and every same-key replay of a success are identical, a replayed failure is a 409 with
 * its code only, and a change that applied but whose invalidation is not accepted yet is a 202.
 */

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);

export const PAGE_PERMISSION_LEVELS = ['none', 'read', 'comment', 'edit', 'manage'] as const;
export const PagePermissionLevelSchema = z.enum(PAGE_PERMISSION_LEVELS);

/** Cursor paging shared by every admin authorization list: an exclusive `after` id, 1..200 per page. */
export const AdminCursorQuerySchema = z.object({
  after: z.string().optional(),
  limit: z.coerce.number().int().optional(),
});

export const AdminRoleIdParamSchema = z.object({ id: z.string() });
export const AdminRoleMemberParamSchema = z.object({ id: z.string(), userId: z.string() });

/** A SHA-256 digest as a refusal returns it and a confirmation must echo it: 64 lowercase hex characters. */
export const ConfirmationDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** The `Idempotency-Key` every Role, membership and root-policy mutation must carry: 1..256 characters, no control characters. */
export const AdminIdempotencyHeaderSchema = z.object({
  'idempotency-key': z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\x00-\x1f\x7f]+$/),
});

/** A Role as an operation reports it. */
export const AdminRoleResultSchema = z.object({
  id: ObjectIdHexSchema,
  displayName: z.string(),
  normalizedName: z.string(),
  description: z.string(),
  color: z.string().nullable(),
  order: z.number(),
  membership: z.enum(['explicit', 'implicit-all']),
  protected: z.boolean(),
  status: z.literal('active'),
});
export type AdminRoleResult = z.infer<typeof AdminRoleResultSchema>;

/**
 * Whether a role-syncing sign-in provider manages the Role's members. An `owned` or `conflicted` Role's
 * members cannot be changed by hand; `conflicted` is a Role that two providers both map.
 */
export const RoleOwnershipSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('unowned') }),
  z.object({ kind: z.literal('owned'), provider: z.string() }),
  z.object({ kind: z.literal('conflicted'), providers: z.array(z.string()) }),
]);
export type RoleOwnership = z.infer<typeof RoleOwnershipSchema>;

/** A Role in the admin list: its display fields, a display-only member count (no policy usage) and who manages its members. */
export const RoleSchema = AdminRoleResultSchema.extend({ memberCount: z.number().int(), ownership: RoleOwnershipSchema });
export type Role = z.infer<typeof RoleSchema>;

export const ListRolesResponseSchema = z.object({ items: z.array(RoleSchema), next: z.string().nullable() });
export type ListRolesResponse = z.infer<typeof ListRolesResponseSchema>;

export const CreateRoleRequestSchema = z.object({
  displayName: z.string(),
  description: z.string().optional(),
  color: z.string().nullable().optional(),
  order: z.number().optional(),
});
export type CreateRoleRequest = z.infer<typeof CreateRoleRequestSchema>;

/** A rename carries the normalized name the caller read; presentation fields may change with it in one write. */
export const UpdateRoleRequestSchema = z.object({
  displayName: z.string().optional(),
  expectedNormalizedName: z.string().optional(),
  description: z.string().optional(),
  color: z.string().nullable().optional(),
  order: z.number().optional(),
});
export type UpdateRoleRequest = z.infer<typeof UpdateRoleRequestSchema>;

/** The public display of a member's User, or `null` when the User row no longer exists. */
export const RoleMemberUserSchema = z.object({
  _id: z.string(),
  username: z.string(),
  name: z.string(),
  status: z.number().int(),
});

export const RoleMemberSchema = z.object({
  userId: ObjectIdHexSchema,
  actorGeneration: z.number().int(),
  user: RoleMemberUserSchema.nullable(),
});
export type RoleMember = z.infer<typeof RoleMemberSchema>;

export const ListRoleMembersResponseSchema = z.object({ items: z.array(RoleMemberSchema), next: z.string().nullable() });
export type ListRoleMembersResponse = z.infer<typeof ListRoleMembersResponseSchema>;

export const AddRoleMemberRequestSchema = z.object({ userId: z.string() });
export type AddRoleMemberRequest = z.infer<typeof AddRoleMemberRequestSchema>;

/** A removal that would leave a policy without a manager must echo the digest the refusal returned. */
export const RemoveRoleMemberRequestSchema = z.object({
  confirmDestructive: z.boolean().optional(),
  confirmationDigest: ConfirmationDigestSchema.optional(),
});
export type RemoveRoleMemberRequest = z.infer<typeof RemoveRoleMemberRequestSchema>;

/** Where a policy applies: the root, or an anchor Page whose path is shown only when the admin may read it. */
export const RoleUsageScopeSchema = z.union([z.literal('root'), z.object({ anchorPageId: ObjectIdHexSchema, path: z.string().nullable() })]);

/**
 * One current policy that names the Role. `healthy` means only that its grant rows and manifest verify; an
 * unhealthy row carries the captured revision and the integrity code instead of a level.
 */
export const RoleUsageSchema = z.discriminatedUnion('health', [
  z.object({
    health: z.literal('healthy'),
    policyId: ObjectIdHexSchema,
    headRevision: ObjectIdHexSchema,
    level: PagePermissionLevelSchema,
    scope: RoleUsageScopeSchema,
  }),
  z.object({
    health: z.literal('unhealthy'),
    policyId: ObjectIdHexSchema,
    headRevision: ObjectIdHexSchema.nullable(),
    code: z.string(),
    level: z.null(),
    scope: RoleUsageScopeSchema,
  }),
]);
export type RoleUsage = z.infer<typeof RoleUsageSchema>;

/** `members`: whether the Role has any member (for `everyone`, whether any user is active). */
export const RoleUsageResponseSchema = z.object({ items: z.array(RoleUsageSchema), next: z.string().nullable(), members: z.boolean() });
export type RoleUsageResponse = z.infer<typeof RoleUsageResponseSchema>;

/** A current external-key mapping. It is the mapping only, not evidence of who wrote it. */
export const RoleExternalKeySchema = z.object({
  id: ObjectIdHexSchema,
  provider: z.string(),
  externalId: z.string(),
  roleId: ObjectIdHexSchema,
  label: z.string().nullable(),
  createdAt: z.string(),
});
export type RoleExternalKey = z.infer<typeof RoleExternalKeySchema>;

export const ListRoleExternalKeysResponseSchema = z.object({ items: z.array(RoleExternalKeySchema), next: z.string().nullable() });
export type ListRoleExternalKeysResponse = z.infer<typeof ListRoleExternalKeysResponseSchema>;

/**
 * An external identity pair. Both fields are required strings; only leading and trailing ASCII spaces are
 * trimmed, and the trimmed value is what is stored and compared. `provider` is 1..64 of
 * `[A-Za-z0-9][A-Za-z0-9._-]*`; `externalId` is 1..256 printable ASCII without spaces. Case is kept.
 */
export const ExternalKeyPairSchema = z.object({ provider: z.string(), externalId: z.string() });
export type ExternalKeyPair = z.infer<typeof ExternalKeyPairSchema>;

/**
 * A mapping to create. `label` is display only: 1..64 characters after trimming leading and trailing ASCII
 * spaces, without control or bidirectional formatting characters. `confirmation` is required for a Role's
 * first mapping to a role-syncing provider: send the values a `MAPPING_CONFIRMATION_REQUIRED` refusal
 * returned, under a new `Idempotency-Key`.
 */
export const SetExternalKeyRequestSchema = ExternalKeyPairSchema.extend({
  label: z.string().optional(),
  confirmation: z.object({ memberCount: z.number().int().min(0), managesPolicy: z.boolean() }).optional(),
});
export type SetExternalKeyRequest = z.infer<typeof SetExternalKeyRequestSchema>;

/** A new label for an existing mapping; `null` removes it. */
export const ExternalKeyLabelRequestSchema = ExternalKeyPairSchema.extend({ label: z.string().nullable() });
export type ExternalKeyLabelRequest = z.infer<typeof ExternalKeyLabelRequestSchema>;

export const ExternalKeyLookupResponseSchema = z.object({ item: RoleExternalKeySchema.nullable() });
export type ExternalKeyLookupResponse = z.infer<typeof ExternalKeyLookupResponseSchema>;

export const ADMIN_AUTHORIZATION_ERROR_CODES = [
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'ROLE_NAME_TAKEN',
  'ROLE_LIMIT_EXCEEDED',
  'ROLE_IDENTITY_STALE',
  'ROLE_PROTECTED',
  'ROLE_INACTIVE',
  'ROLE_IN_USE',
  'ROLE_IMPLICIT',
  'ACTOR_GENERATION_STALE',
  'NOT_A_MEMBER',
  'ALREADY_A_MEMBER',
  'DESTRUCTIVE_CONFIRMATION_REQUIRED',
  'POLICY_REVISION_STALE',
  'POLICY_SNAPSHOT_CONFLICT',
  'POLICY_SNAPSHOT_INVALID',
  'POLICY_UNUSABLE',
  'POLICY_SCOPE_MISMATCH',
  'AUTHORIZATION_OPERATION_IN_PROGRESS',
  'IDEMPOTENCY_KEY_CONFLICT',
  'EXTERNAL_KEY_STALE',
  'EXTERNAL_KEY_TAKEN',
  'ROLE_OWNED',
  'ROLE_OWNERSHIP_CONFLICT',
  'EXTERNAL_KEY_OWNER_CONFLICT',
  'MAPPING_CONFIRMATION_REQUIRED',
  'MAPPING_CONFIRMATION_STALE',
  'CONFLICT',
] as const;
export type AdminAuthorizationErrorCode = (typeof ADMIN_AUTHORIZATION_ERROR_CODES)[number];

/**
 * An admin authorization refusal. A first refusal may carry `details` (the policies in use, the digest and
 * reason to confirm, the integrity code, the binding errors, the providers that own the Role, the values a
 * mapping confirmation must echo); a replayed refusal carries its code only.
 */
export const AdminRoleErrorSchema = z.object({
  error: z.object({
    code: z.enum(ADMIN_AUTHORIZATION_ERROR_CODES),
    message: z.string(),
    operationId: z.string().optional(),
    retryAt: z.string().optional(),
    details: z
      .object({
        policies: z.array(z.object({ policyId: z.string(), anchorPageId: z.string().nullable(), level: z.string().optional() })).optional(),
        members: z.boolean().optional(),
        digest: z.string().optional(),
        reason: z.string().optional(),
        integrityCode: z.string().optional(),
        roleId: z.string().optional(),
        userId: z.string().optional(),
        scope: z.string().optional(),
        bindingErrors: z.array(z.object({ index: z.number().int(), code: z.string() })).optional(),
        provider: z.string().optional(),
        providers: z.array(z.string()).optional(),
        memberCount: z.number().int().optional(),
        managesPolicy: z.boolean().optional(),
        fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
        formErrors: z.array(z.string()).optional(),
      })
      .optional(),
  }),
});
export type AdminRoleError = z.infer<typeof AdminRoleErrorSchema>;

/** The change applied and was audited; its invalidation is not accepted yet, so it is not finished. Resend with the same key to check. */
export const AdminAuthorizationPendingSchema = z.object({
  operationId: ObjectIdHexSchema,
  outcome: z.literal('pending'),
  code: z.literal('AUTHORIZATION_INVALIDATION_PENDING'),
});
export type AdminAuthorizationPending = z.infer<typeof AdminAuthorizationPendingSchema>;

export const AdminRoleWriteResultSchema = z.object({ operationId: ObjectIdHexSchema, outcome: z.literal('applied'), role: AdminRoleResultSchema });
export type AdminRoleWriteResult = z.infer<typeof AdminRoleWriteResultSchema>;

/**
 * An external-key set or label change (`present: true`) or unset (`present: false`) as this operation applied
 * it. A set and a label change report the resulting `label` (`null` for none); an unset has no `label`.
 */
export const AdminExternalKeyResultSchema = z.object({
  operationId: ObjectIdHexSchema,
  outcome: z.literal('applied'),
  externalKey: z.object({
    provider: z.string(),
    externalId: z.string(),
    roleId: ObjectIdHexSchema,
    present: z.boolean(),
    label: z.string().nullable().optional(),
  }),
});
export type AdminExternalKeyResult = z.infer<typeof AdminExternalKeyResultSchema>;

export const AdminRoleDeleteResultSchema = z.object({
  operationId: ObjectIdHexSchema,
  outcome: z.literal('applied'),
  roleId: ObjectIdHexSchema,
  status: z.literal('inactive'),
});
export type AdminRoleDeleteResult = z.infer<typeof AdminRoleDeleteResultSchema>;

/**
 * A membership change. `applied` reports the Role set this change produced; `applied-then-superseded` reports
 * the set read after later changes moved past it.
 */
export const AdminMembershipResultSchema = z.object({
  operationId: ObjectIdHexSchema,
  outcome: z.enum(['applied', 'applied-then-superseded']),
  roleIds: z.array(ObjectIdHexSchema),
  generation: z.number().int(),
});
export type AdminMembershipResult = z.infer<typeof AdminMembershipResultSchema>;
