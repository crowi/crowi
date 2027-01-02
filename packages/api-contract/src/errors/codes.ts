import { z } from '@hono/zod-openapi';

/**
 * Canonical machine-readable error codes shared between the API and web.
 *
 * This is the single source of truth: every modern Hono handler / middleware
 * returns one of these in `{ error: { code, message } }`, and the web client
 * maps each code to a localized message (`ERROR_MESSAGE_KEYS` in
 * `packages/web/src/lib/error-message.ts`, type-checked against `ErrorCode`).
 *
 * Adding a code here forces:
 *   - api handlers to satisfy `ApiErrorSchema.error.code` (typed below), and
 *   - the web map to add a localized entry (or fail `pnpm type-check`).
 *
 * Out of scope: legacy `{ status: 'error', message, errors[] }` envelopes
 * (installer, some `me` blocks) and mail i18n (recipient `User.lang`).
 *
 * Keep this list alphabetised within each group for easy scanning.
 */
export const ERROR_CODES = [
  // --- auth / permission / user status ---
  'AUTHENTICATION_REQUIRED',
  'ADMIN_REQUIRED',
  'THIRD_PARTY_AUTH_REQUIRED',
  'USER_REGISTERED',
  'USER_SUSPENDED',
  'USER_INVITED',
  'USER_NOT_ACTIVE',
  'EMAIL_NOT_CONFIRMED',
  'AUTH_REQUEST_REJECTED',
  'TWO_FACTOR_INVALID',
  // --- two-factor self-service ---
  'CURRENT_PASSWORD_INVALID',
  'TWO_FACTOR_ALREADY_ENABLED',
  'TWO_FACTOR_CODE_INVALID',
  'TWO_FACTOR_ENCRYPTION_UNAVAILABLE',
  'TWO_FACTOR_ENROLLMENT_EXPIRED',
  'TWO_FACTOR_NOT_ENABLED',
  'TWO_FACTOR_PASSWORD_REQUIRED',
  'TWO_FACTOR_RATE_LIMITED',
  'TWO_FACTOR_CONFIRMATION_REQUIRED',
  'TWO_FACTOR_COOKIE_BLOCKED',
  'TWO_FACTOR_SETUP_REQUIRED',
  'TWO_FACTOR_REQUIRED',
  'TWO_FACTOR_REQUIREMENT_NOT_MET',
  // --- passkeys (RFC-0031) ---
  'PASSKEY_DUPLICATE',
  'PASSKEY_INTENT_INVALID',
  'PASSKEY_INVALID',
  'PASSKEY_LIMIT_REACHED',
  'PASSKEY_NOT_ELIGIBLE',
  'PASSKEY_NOT_FOUND',
  'PASSKEY_RATE_LIMITED',
  'PASSKEY_RECENT_AUTH_REQUIRED',
  'PASSKEY_REGISTRATION_ACTIVE',
  'PASSKEY_UNAVAILABLE',
  // --- generic / transport ---
  'INTERNAL_ERROR',
  'VALIDATION_ERROR',
  'INVALID_REQUEST',
  'NOT_FOUND',
  'CONFLICT',
  'SERVICE_UNAVAILABLE',
  'APPLICATION_NOT_INSTALLED',
  // --- page domain ---
  'INVALID_PAGE_ID',
  'PAGE_NOT_FOUND',
  'PAGE_NOT_GRANTED',
  'PAGE_SECTION_NOT_FOUND',
  'PAGE_CONTENT_TYPE_UNSUPPORTED',
  'PAGE_REVISION_ERROR',
  'PAGE_TWIN_EXISTS',
  'INVALID_GRANT',
  // --- page history commands (RFC-0021 Phase 2c-2) ---
  'IDEMPOTENCY_KEY_REQUIRED',
  'IDEMPOTENCY_KEY_CONFLICT',
  'PAGE_TRANSITION_IN_PROGRESS',
  'PAGE_TRANSITION_INCOMPLETE',
  // --- comment / notification domain ---
  'COMMENT_NOT_FOUND',
  'NOTIFICATION_NOT_FOUND',
  // --- user / account domain ---
  'USER_NOT_FOUND',
  'USER_EXISTS',
  'USERNAME_TAKEN',
  'EMAIL_TAKEN',
  'EMAIL_NOT_ALLOWED',
  // --- token-based flows (activation / invite / reset / email change) ---
  'ACTIVATION_ALREADY_COMPLETED',
  'INVALID_ACTIVATION_TOKEN',
  'INVALID_INVITE_TOKEN',
  'INVITE_ALREADY_ACCEPTED',
  'INVALID_RESET_TOKEN',
  'INVALID_EMAIL_CHANGE_TOKEN',
  // --- login / registration ---
  'INVALID_CREDENTIALS',
  'REFRESH_TOKEN_REQUIRED',
  'REGISTRATION_CLOSED',
  'REGISTRATION_EXTERNAL_ONLY',
  // --- sign-in provider switches ---
  'PROVIDER_DISABLED',
  'NO_USABLE_PROVIDER',
  'WOULD_LOCK_OUT_SELF',
  // --- password sign-in limited to administrators ---
  'PASSWORD_SIGN_IN_NOT_ALLOWED',
  'SIGN_IN_METHOD_SETUP_REQUIRED',
  'NO_USABLE_SIGN_IN_METHOD',
  'PASSWORD_SIGN_IN_ADMINS_ONLY',
  'ADMIN_PASSWORD_REQUIRED',
  'LAST_SIGN_IN_METHOD_REQUIRED',
  // --- federated sign-in (RFC-0014) ---
  'FEDERATED_HANDOFF_INVALID',
  'FEDERATED_HANDOFF_CONSUMED',
  // --- federated account linking (RFC-0014 §5.4) ---
  'FEDERATED_IDENTITY_IN_USE',
  'FEDERATED_LINK_AUTH_STATE_CHANGED',
  'FEDERATED_LINK_NOT_LINKED',
  'LINK_COMPLETION_CONSUMED',
  // --- admin subsystems ---
  'ENCRYPTION_NOT_CONFIGURED',
  'MAIL_FROM_NOT_CONFIGURED',
  'MAIL_TEST_FAILED',
  'PLUGIN_NOT_FOUND',
  'PLUGIN_CONFIG_VALIDATION_FAILED',
  'LINKED_IDENTITIES_EXIST',
  'EXTERNAL_DIRECTORY_UNAVAILABLE',
  // --- page authorization administration (RFC-0026) ---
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
  'EXTERNAL_KEY_STALE',
  'EXTERNAL_KEY_TAKEN',
  'ROLE_OWNED',
  'ROLE_OWNERSHIP_CONFLICT',
  'EXTERNAL_KEY_OWNER_CONFLICT',
  'MAPPING_CONFIRMATION_REQUIRED',
  'MAPPING_CONFIRMATION_STALE',
  // --- page hierarchy operations and creation (RFC-0026) ---
  'POLICY_MODEL_REQUIRED',
  'POINTER_OPERATION_BUSY',
  'PREVIEW_STALE',
  'POLICY_CHOICE_REQUIRED',
  'HIERARCHY_CONFIRMATION_REQUIRED',
  'POLICY_IN_USE',
  'OPERATION_IDENTITY_CONFLICT',
  'CREATION_SCOPE_CHANGED',
  'CREATION_CANCELLED',
  'CREATION_NOT_CANCELLABLE',
  'PATH_CONFLICT',
  'HOME_PATH_OCCUPIED',
  'ROOT_PAGE_FOLLOWS_DEFAULT',
  'TOP_PAGE_GRANT_PUBLIC_ONLY',
  // --- authority cutover (RFC-0026 §14) ---
  'AUTHORIZATION_FROZEN',
  // --- artifact (RFC-0020) ---
  'ARTIFACT_SETTINGS_REJECTED',
  'ARTIFACT_WRITE_REJECTED',
  'ARTIFACT_URL_UNAVAILABLE',
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES).openapi('ErrorCode');

export type ErrorCode = (typeof ERROR_CODES)[number];
