import { z } from '@hono/zod-openapi';

import { AuthProviderNameParamSchema, ExternalDirectoryFailureReasonSchema } from './auth-providers';

/**
 * Wire shapes of the test sign-in (RFC-0028 §6.1). A result carries ids, the administrator's own mapping
 * labels, Role names and fixed reason codes — nothing else the provider said.
 */

export const AuthTestSignInStartResponseSchema = z.object({ authorizationUrl: z.string() });
export type AuthTestSignInStartResponse = z.infer<typeof AuthTestSignInStartResponseSchema>;

export const AuthTestSignInCodeParamSchema = AuthProviderNameParamSchema.extend({ code: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

/** `held` is `null` when it is not known which roles the account holds. */
const held = z.boolean().nullable();

export const AuthTestSignInResultSchema = z.object({
  provider: z.string(),
  /** Whether the redirect URI and the client credentials were good enough to exchange the code. */
  exchange: z.discriminatedUnion('status', [
    z.object({ status: z.literal('passed') }),
    z.object({ status: z.literal('failed'), reason: z.enum(['idp_error', 'exchange_failed', 'oidc_verification_failed', 'provider_unconfigured']) }),
  ]),
  /** Whether this account would be allowed to sign in. */
  profile: z.discriminatedUnion('status', [
    z.object({ status: z.literal('not-run') }),
    z.object({ status: z.literal('accepted'), providerUserId: z.string().nullable(), email: z.enum(['verified', 'absent']) }),
    z.object({ status: z.literal('rejected') }),
  ]),
  /** The account's membership of the provider's group; `null` when the provider reports none. */
  group: z
    .discriminatedUnion('status', [
      z.object({ status: z.literal('member'), gate: z.enum(['admitted', 'required-role-missing', 'pending']) }),
      z.object({ status: z.literal('not-a-member') }),
      z.object({ status: z.literal('failed'), reason: ExternalDirectoryFailureReasonSchema }),
    ])
    .nullable(),
  /** The roles of which sign-in requires at least one; `null` when it requires none. */
  requiredRoles: z.object({ allowed: z.boolean().nullable(), items: z.array(z.object({ externalId: z.string(), held })) }).nullable(),
  /** The provider's role mappings; `null` when the provider does not sync roles. */
  mappings: z
    .object({
      items: z.array(z.object({ externalId: z.string(), label: z.string().nullable(), roleId: z.string(), held })),
      truncated: z.boolean(),
    })
    .nullable(),
  /** What a sign-in with this account would do to the administrator's own Roles; `null` when the provider does not sync roles. */
  roles: z
    .discriminatedUnion('status', [
      z.object({
        status: z.literal('preview'),
        items: z.array(
          z.object({
            roleId: z.string(),
            roleName: z.string(),
            change: z.enum(['join', 'leave', 'keep', 'stay-out', 'refused-limit', 'conflicted']),
          }),
        ),
      }),
      z.object({ status: z.literal('not-applied'), reason: z.enum(['sign-in-refused', 'no-report', 'invalid-report', 'plan-failed']) }),
    ])
    .nullable(),
});
export type AuthTestSignInResult = z.infer<typeof AuthTestSignInResultSchema>;
