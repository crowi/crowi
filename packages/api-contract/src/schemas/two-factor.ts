import { z } from '@hono/zod-openapi';

import { ApiErrorSchema } from './common';

export const TwoFactorMethodSchema = z.enum(['totp', 'backup_code']);
export type TwoFactorMethod = z.infer<typeof TwoFactorMethodSchema>;

/** 202 body returned when the first factor passed but the account has two-factor authentication enabled. */
export const TwoFactorChallengeResponseSchema = z.object({
  status: z.literal('two_factor_required'),
  expiresIn: z.number().int().positive(),
  methods: z.array(TwoFactorMethodSchema),
  challengeToken: z.string(),
});
export type TwoFactorChallengeResponse = z.infer<typeof TwoFactorChallengeResponseSchema>;

/** `code` is not restricted to six digits: a backup code is a longer string. */
export const TwoFactorVerifyRequestSchema = z.object({
  challengeToken: z.string().min(1).max(256),
  method: TwoFactorMethodSchema,
  code: z.string().min(1).max(64),
});
export type TwoFactorVerifyRequest = z.infer<typeof TwoFactorVerifyRequestSchema>;

export const TwoFactorInvalidErrorSchema = ApiErrorSchema.extend({
  error: z.object({
    code: z.literal('TWO_FACTOR_INVALID'),
    message: z.string(),
  }),
});

export const AuthRequestRejectedErrorSchema = ApiErrorSchema.extend({
  error: z.object({
    code: z.literal('AUTH_REQUEST_REJECTED'),
    message: z.string(),
  }),
});
