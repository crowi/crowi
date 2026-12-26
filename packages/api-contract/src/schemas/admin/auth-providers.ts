import { z } from '@hono/zod-openapi';

import { PasswordSignInScopeSchema } from './password-sign-in';

export const AuthProviderSchema = z.object({
  /** The registration name of the driver. */
  name: z.string(),
  /** The plugin that registered it. */
  plugin: z.string(),
  kind: z.enum(['oauth2', 'oidc']),
  buttonLabel: z.string(),
  configured: z.boolean(),
  syncsExternalRoles: z.boolean(),
  /** Whether member and role lookups can be made: `absent` when the driver offers none. */
  directory: z.enum(['absent', 'unconfigured', 'configured']),
  /** `false` once an administrator switched it off. */
  enabled: z.boolean(),
  /** Active users with an account of this provider linked. */
  linkedUsers: z.number().int().nonnegative(),
  /**
   * Of those, the ones switching this provider off leaves no way in. While everyone may use a password: no password
   * and no other usable provider. While only administrators may: also no usable passkey.
   */
  usersWithoutOtherSignIn: z.number().int().nonnegative(),
  /** While only administrators may use a password: the ones who would have to set up another method at their next sign-in. */
  usersNeedingSetup: z.number().int().nonnegative(),
});
export type AuthProvider = z.infer<typeof AuthProviderSchema>;

export const ListAuthProvidersResponseSchema = z.object({
  items: z.array(AuthProviderSchema),
  /** Whether "forgot password" can reach a user: mail can be sent and `CLIENT_URL` is set. */
  canSendPasswordReset: z.boolean(),
  passwordSignInScope: PasswordSignInScopeSchema,
  /** Whether this wiki can use passkeys. */
  passkeyAvailable: z.boolean(),
});
export type ListAuthProvidersResponse = z.infer<typeof ListAuthProvidersResponseSchema>;

export const AuthProviderNameParamSchema = z.object({ name: z.string() });

export const UpdateAuthProviderRequestSchema = z.object({ enabled: z.boolean() });
export type UpdateAuthProviderRequest = z.infer<typeof UpdateAuthProviderRequestSchema>;

export const ExternalDirectoryFailureReasonSchema = z.enum([
  'not-configured',
  'unreachable',
  'auth-failed',
  'resource-missing',
  'rate-limited',
  'malformed',
  'unknown',
]);
export type ExternalDirectoryFailureReason = z.infer<typeof ExternalDirectoryFailureReasonSchema>;

export const ExternalGroupRoleSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type ExternalGroupRole = z.infer<typeof ExternalGroupRoleSchema>;

export const ExternalRolesResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), roles: z.array(ExternalGroupRoleSchema) }),
  z.object({ status: z.literal('unavailable'), reason: z.enum(['not-role-syncing', 'no-directory', 'not-configured']) }),
  z.object({ status: z.literal('failed'), reason: ExternalDirectoryFailureReasonSchema }),
]);
export type ExternalRolesResponse = z.infer<typeof ExternalRolesResponseSchema>;

export const SyncRunRequestSchema = z.object({
  /** The `next` of the previous run, to continue after it. Omitted to start from the beginning. */
  after: z
    .string()
    .regex(/^[0-9a-fA-F]{24}$/)
    .optional(),
});
export type SyncRunRequest = z.infer<typeof SyncRunRequestSchema>;

const count = z.number().int().nonnegative();

export const SyncRunResultSchema = z.object({
  runId: z.string(),
  counts: z.object({ reconciled: count, changed: count, unchanged: count, failed: count, notReached: count }),
  deltas: z.object({ applied: count, pending: count, refused: count, notSettled: count, notStarted: count }),
  /** Users the provider reports as holding no role: they left the group, or hold none of the required roles. */
  departed: z.array(
    z.object({
      userId: z.string(),
      username: z.string(),
      name: z.string(),
      status: z.number().int(),
      reason: z.enum(['left', 'required-role-missing']),
    }),
  ),
  departedTruncated: z.boolean(),
  /** `null` when the run reached everyone; `''` when it has to start again from the beginning. */
  next: z.string().nullable(),
  stoppedBy: z.enum(['deadline', 'rate-limited']).nullable(),
});
export type SyncRunResult = z.infer<typeof SyncRunResultSchema>;

export const ExternalDirectoryUnavailableErrorSchema = z.object({
  error: z.object({
    code: z.literal('EXTERNAL_DIRECTORY_UNAVAILABLE'),
    message: z.string(),
    details: z.object({
      reason: z.enum([...ExternalDirectoryFailureReasonSchema.options, 'not-role-syncing', 'no-directory']),
    }),
  }),
});
export type ExternalDirectoryUnavailableError = z.infer<typeof ExternalDirectoryUnavailableErrorSchema>;
