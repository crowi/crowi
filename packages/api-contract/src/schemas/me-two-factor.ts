import { z } from '@hono/zod-openapi';

import { TokenAuthResponseSchema } from './auth';
import { ApiErrorSchema } from './common';
import { TwoFactorMethodSchema } from './two-factor';

export const TwoFactorStatusResponseSchema = z.object({
  enabled: z.boolean(),
  enabledAt: z.string().nullable(),
  backupCodesRemaining: z.number().int().nonnegative(),
  backupCodesConfirmed: z.boolean(),
  hasPassword: z.boolean(),
  encryptionAvailable: z.boolean(),
  /** The wiki-wide switch: two-step verification is required for people who sign in with a password. */
  required: z.boolean(),
  /** The requirement applies to the calling session and is not yet met. */
  setupRequired: z.boolean(),
});
export type TwoFactorStatusResponse = z.infer<typeof TwoFactorStatusResponseSchema>;

export const TwoFactorSetupRequestSchema = z.object({ password: z.string().min(1).max(256) });

export const TwoFactorSetupResponseSchema = z.object({
  otpauthUri: z.string().min(1),
  manualEntrySecret: z.string().min(1),
  expiresAt: z.string(),
});
export type TwoFactorSetupResponse = z.infer<typeof TwoFactorSetupResponseSchema>;

export const TwoFactorSetupConfirmRequestSchema = z.object({ code: z.string().min(1).max(64) });

export const TwoFactorFactorRequestSchema = z.object({
  password: z.string().min(1).max(256),
  method: TwoFactorMethodSchema,
  code: z.string().min(1).max(64),
});
export type TwoFactorFactorRequest = z.infer<typeof TwoFactorFactorRequestSchema>;

/** `replace` asks to remove two-factor in order to enroll a new authenticator while it is required. */
export const TwoFactorDisableRequestSchema = TwoFactorFactorRequestSchema.extend({ replace: z.boolean().optional() });
export type TwoFactorDisableRequest = z.infer<typeof TwoFactorDisableRequestSchema>;

/** `backupCodesGeneratedAt` names the set, so an acknowledgement cannot confirm a set made since. */
export const TwoFactorBackupCodesResponseSchema = TokenAuthResponseSchema.extend({
  backupCodes: z.array(z.string()).min(1),
  backupCodesGeneratedAt: z.string().min(1),
});
export type TwoFactorBackupCodesResponse = z.infer<typeof TwoFactorBackupCodesResponseSchema>;

export const TwoFactorAcknowledgeRequestSchema = z.object({ backupCodesGeneratedAt: z.string().min(1) });
export const TwoFactorAcknowledgeResponseSchema = z.object({ backupCodesConfirmed: z.boolean() });
export const TwoFactorDisableResponseSchema = z.object({ disabled: z.literal(true) });

export const TwoFactorSelfServiceErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'AUTH_REQUEST_REJECTED',
  'FORBIDDEN',
  'CURRENT_PASSWORD_INVALID',
  'TWO_FACTOR_CODE_INVALID',
  'TWO_FACTOR_ALREADY_ENABLED',
  'TWO_FACTOR_NOT_ENABLED',
  'TWO_FACTOR_ENROLLMENT_EXPIRED',
  'TWO_FACTOR_PASSWORD_REQUIRED',
  'TWO_FACTOR_ENCRYPTION_UNAVAILABLE',
  'TWO_FACTOR_RATE_LIMITED',
  'TWO_FACTOR_CONFIRMATION_REQUIRED',
  'TWO_FACTOR_COOKIE_BLOCKED',
  'TWO_FACTOR_REQUIRED',
]);

export const TwoFactorSelfServiceErrorSchema = ApiErrorSchema.extend({
  error: z.object({
    code: TwoFactorSelfServiceErrorCodeSchema,
    message: z.string(),
    details: z.any().optional(),
  }),
});
export type TwoFactorSelfServiceError = z.infer<typeof TwoFactorSelfServiceErrorSchema>;
