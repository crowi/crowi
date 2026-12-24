/**
 * Passkey (WebAuthn) wire types, shared by the anonymous sign-in routes and the
 * `/me/passkeys*` settings routes. Binary values are canonical unpadded
 * base64url, the same shape the browser's `toJSON()` and `@simplewebauthn`
 * exchange.
 */
import { z } from '@hono/zod-openapi';

import { ErrorCodeSchema } from '../errors/codes';
import { TokenAuthResponseSchema } from './auth';
import { ApiErrorSchema } from './common';
import { TwoFactorMethodSchema } from './two-factor';

export const PASSKEY_MAX_CREDENTIAL_ID_BYTES = 1023;
export const PASSKEY_MAX_BLOB_BYTES = 8 * 1024;
export const PASSKEY_NAME_MAX_LENGTH = 80;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Unpadded, and the unused bits of the last character are zero, so re-encoding the bytes gives the same text. */
function isCanonicalBase64Url(value: string): boolean {
  if (!BASE64URL.test(value) || value.length % 4 === 1) return false;
  const last = ALPHABET.indexOf(value[value.length - 1]);
  if (value.length % 4 === 2) return (last & 0x0f) === 0;
  if (value.length % 4 === 3) return (last & 0x03) === 0;
  return true;
}

const decodedLength = (value: string): number => Math.floor((value.length * 3) / 4);

const base64Url = (maxBytes: number) =>
  z
    .string()
    .min(1)
    .max(Math.ceil((maxBytes * 4) / 3))
    .refine((value) => isCanonicalBase64Url(value) && decodedLength(value) <= maxBytes, { message: 'not a canonical base64url value within the limit' });

const base64UrlExact = (bytes: number) => base64Url(bytes).refine((value) => decodedLength(value) === bytes, { message: `must be ${bytes} bytes` });

export const PasskeyTokenSchema = base64UrlExact(32);
const CredentialIdSchema = base64Url(PASSKEY_MAX_CREDENTIAL_ID_BYTES);
const BlobSchema = base64Url(PASSKEY_MAX_BLOB_BYTES);

export const PasskeyNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(PASSKEY_NAME_MAX_LENGTH)
  .refine((value) => !/\p{Cc}/u.test(value), { message: 'must not contain control characters' });

export const PasskeyCapabilitySchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), rpId: z.string(), origin: z.string() }),
  z.object({
    available: z.literal(false),
    reason: z.enum(['PUBLIC_URL_UNAVAILABLE', 'INSECURE_ORIGIN', 'INVALID_RP_ID', 'LOCAL_SIGN_IN_DISABLED']),
  }),
]);
export type PasskeyCapability = z.infer<typeof PasskeyCapabilitySchema>;
export type PasskeyUnavailableReason = Extract<PasskeyCapability, { available: false }>['reason'];

const CredentialDescriptorSchema = z.object({ id: z.string(), type: z.string(), transports: z.array(z.string()).optional() });
const UserVerificationSchema = z.enum(['required', 'preferred', 'discouraged']);

export const PasskeyAuthenticationOptionsSchema = z.object({
  challenge: z.string(),
  rpId: z.string().optional(),
  timeout: z.number().optional(),
  userVerification: UserVerificationSchema.optional(),
  allowCredentials: z.array(CredentialDescriptorSchema).optional(),
  hints: z.array(z.string()).optional(),
  extensions: z.unknown().optional(),
});
export type PasskeyAuthenticationOptions = z.infer<typeof PasskeyAuthenticationOptionsSchema>;

export const PasskeyRegistrationOptionsSchema = z.object({
  rp: z.object({ name: z.string(), id: z.string().optional() }),
  user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
  challenge: z.string(),
  pubKeyCredParams: z.array(z.object({ alg: z.number(), type: z.literal('public-key') })),
  timeout: z.number().optional(),
  excludeCredentials: z.array(CredentialDescriptorSchema).optional(),
  authenticatorSelection: z
    .object({
      authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
      residentKey: z.enum(['required', 'preferred', 'discouraged']).optional(),
      requireResidentKey: z.boolean().optional(),
      userVerification: UserVerificationSchema.optional(),
    })
    .optional(),
  attestation: z.enum(['direct', 'enterprise', 'indirect', 'none']).optional(),
  attestationFormats: z.array(z.string()).optional(),
  hints: z.array(z.string()).optional(),
  extensions: z.unknown().optional(),
});
export type PasskeyRegistrationOptions = z.infer<typeof PasskeyRegistrationOptionsSchema>;

/** Extension outputs grant nothing; unknown keys are kept out of every decision. */
const ExtensionResultsSchema = z.record(z.string(), z.unknown());
const AttachmentSchema = z.enum(['platform', 'cross-platform']);

export const PasskeyAuthenticationResponseSchema = z
  .object({
    id: CredentialIdSchema,
    rawId: CredentialIdSchema,
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: BlobSchema,
      authenticatorData: BlobSchema,
      signature: BlobSchema,
      userHandle: base64UrlExact(32),
    }),
    clientExtensionResults: ExtensionResultsSchema,
    authenticatorAttachment: AttachmentSchema.optional(),
  })
  .refine((value) => value.id === value.rawId, { message: 'id and rawId differ' });
export type PasskeyAuthenticationResponse = z.infer<typeof PasskeyAuthenticationResponseSchema>;

export const PasskeyRegistrationResponseSchema = z
  .object({
    id: CredentialIdSchema,
    rawId: CredentialIdSchema,
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: BlobSchema,
      attestationObject: BlobSchema,
      transports: z.array(z.string().max(32)).max(16).optional(),
      authenticatorData: BlobSchema.optional(),
      publicKey: BlobSchema.optional(),
      publicKeyAlgorithm: z.number().int().optional(),
    }),
    clientExtensionResults: ExtensionResultsSchema,
    authenticatorAttachment: AttachmentSchema.optional(),
  })
  .refine((value) => value.id === value.rawId, { message: 'id and rawId differ' });
export type PasskeyRegistrationResponse = z.infer<typeof PasskeyRegistrationResponseSchema>;

export const PasskeyOptionsRequestSchema = z.object({});

export const PasskeyOptionsResponseSchema = z.object({
  challengeToken: z.string(),
  expiresIn: z.number().int(),
  options: PasskeyAuthenticationOptionsSchema,
});
export type PasskeyOptionsResponse<T = PasskeyAuthenticationOptions> = { challengeToken: string; expiresIn: number; options: T };

export const PasskeyVerifyRequestSchema = z.object({ challengeToken: PasskeyTokenSchema, response: PasskeyAuthenticationResponseSchema });

export const PasskeySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  rpId: z.string(),
  usableHere: z.boolean(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type PasskeySummary = z.infer<typeof PasskeySummarySchema>;

export const PasskeyStatusSchema = z.object({
  capability: PasskeyCapabilitySchema,
  passkeys: z.array(PasskeySummarySchema),
  hasPassword: z.boolean(),
  localSignInAllowed: z.boolean(),
  totpEnabled: z.boolean(),
});
export type PasskeyStatus = z.infer<typeof PasskeyStatusSchema>;

export const PasskeyRegistrationStartRequestSchema = z.object({});

export const PasskeyRegistrationStartResponseSchema = z.object({
  intentToken: z.string(),
  expiresIn: z.number().int(),
  proofOptions: PasskeyAuthenticationOptionsSchema.nullable(),
  totpEnabled: z.boolean(),
});
export type PasskeyRegistrationStartResponse = z.infer<typeof PasskeyRegistrationStartResponseSchema>;

const PasswordProofSchema = z.object({
  kind: z.literal('password'),
  password: z.string().min(1).max(256),
  factor: z.object({ method: TwoFactorMethodSchema, code: z.string().min(1).max(64) }).optional(),
});
const PasskeyProofSchema = z.object({ kind: z.literal('passkey'), response: PasskeyAuthenticationResponseSchema });

export const PasskeyRegistrationAuthorizeRequestSchema = z.object({
  intentToken: PasskeyTokenSchema,
  proof: z.discriminatedUnion('kind', [PasswordProofSchema, PasskeyProofSchema]),
});
export type PasskeyRegistrationAuthorizeRequest = z.infer<typeof PasskeyRegistrationAuthorizeRequestSchema>;

export const PasskeyRegistrationAuthorizeResponseSchema = z.object({
  authorization: z.string(),
  expiresIn: z.number().int(),
  options: PasskeyRegistrationOptionsSchema,
});
export type PasskeyRegistrationAuthorizeResponse = z.infer<typeof PasskeyRegistrationAuthorizeResponseSchema>;

export const PasskeyRegistrationFinishRequestSchema = z.object({
  intentToken: PasskeyTokenSchema,
  authorization: PasskeyTokenSchema,
  name: PasskeyNameSchema.optional(),
  response: PasskeyRegistrationResponseSchema,
});
export type PasskeyRegistrationFinishRequest = z.infer<typeof PasskeyRegistrationFinishRequestSchema>;

export const PasskeyRegistrationCancelRequestSchema = z.object({ intentToken: PasskeyTokenSchema });

export const PasskeyRenameRequestSchema = z.object({ name: PasskeyNameSchema });

export const PasskeyIdParamSchema = z.object({ id: z.string().uuid() });

export const PasskeyMutationResponseSchema = TokenAuthResponseSchema.extend({ passkeys: z.array(PasskeySummarySchema) });
export type PasskeyMutationResponse = z.infer<typeof PasskeyMutationResponseSchema>;

/**
 * The codes only these routes answer, which need no web wording of their own. `FORBIDDEN` is the refusal of a
 * credential that is not a web session, as on the other self-service routes.
 */
export const PasskeyRouteErrorCodeSchema = z.enum(['FORBIDDEN', 'PAYLOAD_TOO_LARGE']);

export const PasskeyErrorSchema = ApiErrorSchema.extend({
  error: z.object({ code: z.union([ErrorCodeSchema, PasskeyRouteErrorCodeSchema]), message: z.string(), details: z.any().optional() }),
});
export type PasskeyError = z.infer<typeof PasskeyErrorSchema>;
