import { z } from '@hono/zod-openapi';

export const PasswordSignInScopeSchema = z.enum(['all', 'admins-only']);
export type PasswordSignInScope = z.infer<typeof PasswordSignInScopeSchema>;

export const PasswordSignInStatusResponseSchema = z.object({
  scope: PasswordSignInScopeSchema,
  /** `(hasUsableProvider || passkeyAvailable) && adminsWithoutPassword === 0` — what switching from `all` needs. */
  canEnable: z.boolean(),
  hasUsableProvider: z.boolean(),
  passkeyAvailable: z.boolean(),
  /** Active non-administrators with neither a usable external account nor a passkey of the current RP ID. */
  usersWithoutSignInMethod: z.number().int().nonnegative(),
  adminsWithoutPassword: z.number().int().nonnegative(),
  canSendPasswordReset: z.boolean(),
});
export type PasswordSignInStatusResponse = z.infer<typeof PasswordSignInStatusResponseSchema>;

export const UpdatePasswordSignInRequestSchema = z.object({ scope: PasswordSignInScopeSchema });
export type UpdatePasswordSignInRequest = z.infer<typeof UpdatePasswordSignInRequestSchema>;
