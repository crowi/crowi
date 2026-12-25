import { z } from '@hono/zod-openapi';

import { ApiErrorSchema } from '../common';

/**
 * Registration mode enum.
 *
 * NOTE: 'Resricted' is intentionally a typo (sic) — it matches the historical
 * value persisted in the `crowi.security:registrationMode` config key. Renaming
 * to 'Restricted' would require a separate data migration task. For now we
 * preserve backward compatibility and accept the misspelled value at the API
 * boundary. UIs can present 'Restricted' to users while sending 'Resricted'
 * over the wire.
 *
 * See: packages/api/src/models/config.ts (SECURITY_REGISTRATION_MODE_RESTRICTED)
 */
export const RegistrationModeSchema = z.enum(['Open', 'Resricted', 'Closed']);
export type RegistrationMode = z.infer<typeof RegistrationModeSchema>;

/** Which ways of creating an account are offered: any, or only signing in with an external account. */
export const RegistrationMethodsSchema = z.enum(['all', 'external-only']);
export type RegistrationMethods = z.infer<typeof RegistrationMethodsSchema>;

/**
 * Canonical shape of the security settings on the wire.
 *
 * Mirrors the registration-related `security:*` keys in the `crowi` config
 * namespace:
 *   - security:registrationMode       -> registrationMode
 *   - security:registrationWhiteList  -> registrationWhiteList
 *   - security:linkCardEnabled        -> linkCardEnabled
 *   - security:htmlSanitizationEnabled -> htmlSanitizationEnabled
 *   - security:trustedProxyCidrs       -> trustedProxyCidrs
 *   - security:registrationMethods     -> registrationMethods
 *
 * NOTE: the legacy site-wide HTTP Basic auth (`security:basicName` /
 * `security:basicSecret`) was removed (breaking change). In the split
 * Next.js + Hono architecture, gate the site at a reverse proxy instead.
 * The old config keys, if present in the DB, are simply ignored.
 *
 * `trustedProxyCidrs` lists the reverse proxies (IP or CIDR) whose
 * `X-Forwarded-For` hops are skipped to find the client IP; empty (the
 * default) means the forwarding header is never read.
 *
 * `linkCardEnabled` controls whether the core `@[card](url)` link-card embed
 * may fetch OGP metadata from external URLs. `htmlSanitizationEnabled`
 * controls whether Markdown HTML is displayed with the strict sanitizer (ON,
 * the default) or the relaxed one (OFF). For both, a missing / non-boolean
 * stored value reads as `true`.
 *
 * Every field of the response is always present: the server returns the
 * effective settings, not an echo of the request.
 */
export const SecuritySettingsSchema = z.object({
  registrationMode: RegistrationModeSchema,
  registrationWhiteList: z.array(z.string()),
  linkCardEnabled: z.boolean(),
  htmlSanitizationEnabled: z.boolean(),
  trustedProxyCidrs: z.array(z.string()),
  registrationMethods: RegistrationMethodsSchema,
});
export type SecuritySettings = z.infer<typeof SecuritySettingsSchema>;

/**
 * Request body for PUT /admin/security.
 *
 * Every field is optional and only the fields present are written; an omitted
 * field keeps its stored value (no default is saved). `{}` is a no-op that
 * returns the current settings. `registrationWhiteList` is a strict
 * `string[]` (`[]` clears the list); the server trims entries and drops empty
 * ones to mirror the legacy `stringToArrayFilter` behavior.
 */
export const UpdateSecuritySettingsRequestSchema = SecuritySettingsSchema.partial();
export type UpdateSecuritySettingsRequest = z.infer<typeof UpdateSecuritySettingsRequestSchema>;

/**
 * Response shape for both GET /admin/security and PUT /admin/security.
 *
 * PUT returns the post-update settings (rather than `{ ok: true }`) so the UI
 * can avoid an extra round-trip after saving.
 */
export const GetSecuritySettingsResponseSchema = SecuritySettingsSchema;
export type GetSecuritySettingsResponse = z.infer<typeof GetSecuritySettingsResponseSchema>;

export const UpdateSecuritySettingsResponseSchema = SecuritySettingsSchema;
export type UpdateSecuritySettingsResponse = z.infer<typeof UpdateSecuritySettingsResponseSchema>;

/** What must hold before two-step verification can be made mandatory, in the order the screen lists them. */
export const TwoFactorRequirementConditionsSchema = z.object({
  encryption: z.boolean(),
  twoFactor: z.boolean(),
  backupCodes: z.boolean(),
  recentSignIn: z.boolean(),
});
export type TwoFactorRequirementConditions = z.infer<typeof TwoFactorRequirementConditionsSchema>;

export const TwoFactorRequirementResponseSchema = z.object({
  required: z.boolean(),
  conditions: TwoFactorRequirementConditionsSchema,
  /** Active accounts with a password and no two-step verification. */
  usersToBeAsked: z.number().int().nonnegative(),
});
export type TwoFactorRequirementResponse = z.infer<typeof TwoFactorRequirementResponseSchema>;

export const UpdateTwoFactorRequirementRequestSchema = z.object({ required: z.boolean() });
export type UpdateTwoFactorRequirementRequest = z.infer<typeof UpdateTwoFactorRequirementRequestSchema>;

/** 403: `ADMIN_REQUIRED`, `TWO_FACTOR_SETUP_REQUIRED` or `AUTH_REQUEST_REJECTED`; 409: `TWO_FACTOR_REQUIREMENT_NOT_MET` (`details.unmet`) or `TWO_FACTOR_COOKIE_BLOCKED`. */
export const TwoFactorRequirementErrorSchema = ApiErrorSchema;
