import type { ErrorCode } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

/**
 * Localize a server-returned error `code` for display.
 *
 * The API returns machine-readable `ErrorCode`s (see
 * `@crowi/api-contract`'s `ERROR_CODES`) plus an English `message` meant as a
 * developer-facing fallback. This helper turns a code into the viewer's
 * locale via paraglide, falling back to the server `message` (or a generic
 * "unknown" string) when the code is missing/unrecognised.
 *
 * Usage from a mutation hook + form:
 *
 *   // hook: carry the wire code on the thrown error
 *   const err = new Error(body.error?.message) as Error & { code?: string };
 *   err.code = body.error?.code;
 *   throw err;
 *
 *   // component: localize at display time
 *   catch (e) {
 *     const code = (e as { code?: string }).code;
 *     setError(errorMessage(code, e instanceof Error ? e.message : undefined));
 *   }
 */

/**
 * A paraglide message accessor. Every `errors.*` message is parameterless,
 * so the call signature collapses to `() => string` for our purposes.
 */
type MessageFn = () => string;

/**
 * Exhaustive `ErrorCode -> localized message` table.
 *
 * Typed as `Record<ErrorCode, MessageFn>` via `satisfies` so that adding a
 * new code to `ERROR_CODES` (in `@crowi/api-contract`) without a web mapping
 * here is a compile error — the contract and the UI can never drift.
 *
 * Several codes intentionally reuse a pre-existing `errors.*` key (e.g.
 * `AUTHENTICATION_REQUIRED -> errors.auth_required`) rather than renaming the
 * key, to avoid churn in call sites that already use those keys directly.
 *
 * Not every server-side error code lives here. `PUT /me`'s
 * `EMAIL_LOCKED_BY_FEDERATED_IDENTITY` rides the legacy
 * `ProfileErrorResponseSchema` envelope, whose `code` is free-form rather
 * than the shared `ErrorCode` enum, so `profile-form.tsx` localizes it
 * directly — promoting it to `ErrorCode` for one route would be an
 * unrelated global schema change.
 */
export const ERROR_MESSAGE_KEYS = {
  // auth / permission / user status
  AUTHENTICATION_REQUIRED: m['errors.auth_required'],
  ADMIN_REQUIRED: m['errors.admin_required'],
  THIRD_PARTY_AUTH_REQUIRED: m['errors.third_party_auth_required'],
  USER_REGISTERED: m['errors.user_registered'],
  USER_SUSPENDED: m['errors.user_suspended'],
  USER_INVITED: m['errors.user_invited'],
  USER_NOT_ACTIVE: m['errors.user_not_active'],
  EMAIL_NOT_CONFIRMED: m['errors.email_not_confirmed'],
  AUTH_REQUEST_REJECTED: m['errors.auth_request_rejected'],
  TWO_FACTOR_INVALID: m['errors.two_factor_invalid'],
  // two-factor self-service
  CURRENT_PASSWORD_INVALID: m['errors.current_password_invalid'],
  TWO_FACTOR_ALREADY_ENABLED: m['errors.two_factor_already_enabled'],
  TWO_FACTOR_CODE_INVALID: m['errors.two_factor_code_invalid'],
  TWO_FACTOR_ENCRYPTION_UNAVAILABLE: m['errors.two_factor_encryption_unavailable'],
  TWO_FACTOR_ENROLLMENT_EXPIRED: m['errors.two_factor_enrollment_expired'],
  TWO_FACTOR_NOT_ENABLED: m['errors.two_factor_not_enabled'],
  TWO_FACTOR_PASSWORD_REQUIRED: m['errors.two_factor_password_required'],
  TWO_FACTOR_RATE_LIMITED: m['errors.two_factor_rate_limited'],
  TWO_FACTOR_CONFIRMATION_REQUIRED: m['errors.two_factor_confirmation_required'],
  TWO_FACTOR_COOKIE_BLOCKED: m['errors.two_factor_cookie_blocked'],
  TWO_FACTOR_REQUIRED: m['errors.two_factor_required'],
  TWO_FACTOR_REQUIREMENT_NOT_MET: m['errors.two_factor_requirement_not_met'],
  TWO_FACTOR_SETUP_REQUIRED: m['errors.two_factor_setup_required'],
  // passkeys
  PASSKEY_DUPLICATE: m['errors.passkey_duplicate'],
  PASSKEY_INTENT_INVALID: m['errors.passkey_intent_invalid'],
  PASSKEY_INVALID: m['errors.passkey_invalid'],
  PASSKEY_LIMIT_REACHED: m['errors.passkey_limit_reached'],
  PASSKEY_NOT_ELIGIBLE: m['errors.passkey_not_eligible'],
  PASSKEY_NOT_FOUND: m['errors.passkey_not_found'],
  PASSKEY_RATE_LIMITED: m['errors.passkey_rate_limited'],
  PASSKEY_RECENT_AUTH_REQUIRED: m['errors.passkey_recent_auth_required'],
  PASSKEY_REGISTRATION_ACTIVE: m['errors.passkey_registration_active'],
  PASSKEY_UNAVAILABLE: m['errors.passkey_unavailable'],
  // generic / transport
  INTERNAL_ERROR: m['errors.internal_error'],
  VALIDATION_ERROR: m['errors.validation_error'],
  INVALID_REQUEST: m['errors.invalid_request'],
  NOT_FOUND: m['errors.not_found'],
  CONFLICT: m['errors.conflict_generic'],
  SERVICE_UNAVAILABLE: m['errors.service_unavailable'],
  APPLICATION_NOT_INSTALLED: m['errors.application_not_installed'],
  // page domain
  INVALID_PAGE_ID: m['errors.invalid_page_id'],
  PAGE_NOT_FOUND: m['errors.page_not_found'],
  PAGE_NOT_GRANTED: m['errors.page_not_granted'],
  PAGE_SECTION_NOT_FOUND: m['errors.not_found'],
  PAGE_CONTENT_TYPE_UNSUPPORTED: m['errors.invalid_request'],
  PAGE_REVISION_ERROR: m['errors.page_revision_error'],
  PAGE_TWIN_EXISTS: m['errors.page_twin_exists'],
  INVALID_GRANT: m['errors.invalid_grant'],
  // page history commands (RFC-0021 Phase 2c-2). The two 409s below are
  // deliberately distinct from PAGE_REVISION_ERROR's 409: that one means "your
  // edit raced another edit", these mean "the page itself is being moved".
  IDEMPOTENCY_KEY_REQUIRED: m['errors.idempotency_key_required'],
  IDEMPOTENCY_KEY_CONFLICT: m['errors.idempotency_key_conflict'],
  PAGE_TRANSITION_IN_PROGRESS: m['errors.page_transition_in_progress'],
  PAGE_TRANSITION_INCOMPLETE: m['errors.page_transition_incomplete'],
  // comment / notification
  COMMENT_NOT_FOUND: m['errors.comment_not_found'],
  NOTIFICATION_NOT_FOUND: m['errors.notification_not_found'],
  // user / account
  USER_NOT_FOUND: m['errors.user_not_found'],
  USER_EXISTS: m['errors.user_exists'],
  USERNAME_TAKEN: m['errors.username_taken'],
  EMAIL_TAKEN: m['errors.email_taken'],
  EMAIL_NOT_ALLOWED: m['errors.email_not_allowed'],
  // token flows
  ACTIVATION_ALREADY_COMPLETED: m['errors.activation_already_completed'],
  INVALID_ACTIVATION_TOKEN: m['errors.invalid_activation_token'],
  INVALID_INVITE_TOKEN: m['errors.invalid_invite_token'],
  INVITE_ALREADY_ACCEPTED: m['errors.invite_already_accepted'],
  INVALID_RESET_TOKEN: m['errors.invalid_reset_token'],
  INVALID_EMAIL_CHANGE_TOKEN: m['errors.invalid_email_change_token'],
  // login / registration
  INVALID_CREDENTIALS: m['errors.invalid_credentials'],
  REFRESH_TOKEN_REQUIRED: m['errors.refresh_token_required'],
  REGISTRATION_CLOSED: m['errors.registration_closed'],
  REGISTRATION_EXTERNAL_ONLY: m['errors.registration_external_only'],
  // sign-in provider switches
  PROVIDER_DISABLED: m['errors.provider_disabled'],
  NO_USABLE_PROVIDER: m['errors.no_usable_provider'],
  WOULD_LOCK_OUT_SELF: m['errors.would_lock_out_self'],
  // password sign-in limited to administrators
  PASSWORD_SIGN_IN_NOT_ALLOWED: m['errors.password_sign_in_not_allowed'],
  SIGN_IN_METHOD_SETUP_REQUIRED: m['errors.sign_in_method_setup_required'],
  NO_USABLE_SIGN_IN_METHOD: m['errors.no_usable_sign_in_method'],
  PASSWORD_SIGN_IN_ADMINS_ONLY: m['errors.password_sign_in_admins_only'],
  ADMIN_PASSWORD_REQUIRED: m['errors.admin_password_required'],
  LAST_SIGN_IN_METHOD_REQUIRED: m['errors.last_sign_in_method_required'],
  // federated sign-in (RFC-0014)
  FEDERATED_HANDOFF_INVALID: m['errors.federated_handoff_invalid'],
  FEDERATED_HANDOFF_CONSUMED: m['errors.federated_handoff_consumed'],
  // federated account linking (RFC-0014 §5.4)
  FEDERATED_IDENTITY_IN_USE: m['errors.federated_identity_in_use'],
  FEDERATED_LINK_AUTH_STATE_CHANGED: m['errors.federated_link_auth_state_changed'],
  FEDERATED_LINK_NOT_LINKED: m['errors.federated_link_not_linked'],
  LINK_COMPLETION_CONSUMED: m['errors.link_completion_consumed'],
  // admin subsystems
  ENCRYPTION_NOT_CONFIGURED: m['errors.encryption_key_not_set'],
  MAIL_FROM_NOT_CONFIGURED: m['errors.mail_from_not_configured'],
  MAIL_TEST_FAILED: m['errors.mail_test_failed'],
  PLUGIN_NOT_FOUND: m['errors.plugin_not_found'],
  PLUGIN_CONFIG_VALIDATION_FAILED: m['errors.plugin_config_validation_failed'],
  // Generic fallback for LINKED_IDENTITIES_EXIST; the primary UI path
  // (plugin-config-form.tsx's confirmation dialog) renders its own
  // count-bearing message instead of this parameterless one.
  LINKED_IDENTITIES_EXIST: m['errors.linked_identities_exist'],
  EXTERNAL_DIRECTORY_UNAVAILABLE: m['errors.external_directory_unavailable'],
  // page authorization administration (RFC-0026)
  ROLE_NAME_TAKEN: m['errors.role_name_taken'],
  ROLE_LIMIT_EXCEEDED: m['errors.role_limit_exceeded'],
  ROLE_IDENTITY_STALE: m['errors.role_identity_stale'],
  ROLE_PROTECTED: m['errors.role_protected'],
  ROLE_INACTIVE: m['errors.role_inactive'],
  ROLE_IN_USE: m['errors.role_in_use'],
  ROLE_IMPLICIT: m['errors.role_implicit'],
  ACTOR_GENERATION_STALE: m['errors.actor_generation_stale'],
  NOT_A_MEMBER: m['errors.not_a_member'],
  ALREADY_A_MEMBER: m['errors.already_a_member'],
  DESTRUCTIVE_CONFIRMATION_REQUIRED: m['errors.destructive_confirmation_required'],
  POLICY_REVISION_STALE: m['errors.policy_revision_stale'],
  POLICY_SNAPSHOT_CONFLICT: m['errors.policy_snapshot_conflict'],
  POLICY_SNAPSHOT_INVALID: m['errors.policy_snapshot_invalid'],
  POLICY_UNUSABLE: m['errors.policy_unusable'],
  POLICY_SCOPE_MISMATCH: m['errors.policy_scope_mismatch'],
  AUTHORIZATION_OPERATION_IN_PROGRESS: m['errors.authorization_operation_in_progress'],
  EXTERNAL_KEY_STALE: m['errors.external_key_stale'],
  EXTERNAL_KEY_TAKEN: m['errors.external_key_taken'],
  ROLE_OWNED: m['errors.role_owned'],
  ROLE_OWNERSHIP_CONFLICT: m['errors.role_ownership_conflict'],
  EXTERNAL_KEY_OWNER_CONFLICT: m['errors.external_key_owner_conflict'],
  MAPPING_CONFIRMATION_REQUIRED: m['errors.mapping_confirmation_required'],
  MAPPING_CONFIRMATION_STALE: m['errors.mapping_confirmation_stale'],
  // page hierarchy operations and creation (RFC-0026)
  POLICY_MODEL_REQUIRED: m['errors.policy_model_required'],
  POINTER_OPERATION_BUSY: m['errors.pointer_operation_busy'],
  PREVIEW_STALE: m['errors.preview_stale'],
  POLICY_CHOICE_REQUIRED: m['errors.policy_choice_required'],
  HIERARCHY_CONFIRMATION_REQUIRED: m['errors.hierarchy_confirmation_required'],
  POLICY_IN_USE: m['errors.policy_in_use'],
  OPERATION_IDENTITY_CONFLICT: m['errors.operation_identity_conflict'],
  CREATION_SCOPE_CHANGED: m['errors.creation_scope_changed'],
  CREATION_CANCELLED: m['errors.creation_cancelled'],
  CREATION_NOT_CANCELLABLE: m['errors.creation_not_cancellable'],
  PATH_CONFLICT: m['errors.path_conflict'],
  HOME_PATH_OCCUPIED: m['errors.home_path_occupied'],
  ROOT_PAGE_FOLLOWS_DEFAULT: m['edit.page_access.root_refused'],
  TOP_PAGE_GRANT_PUBLIC_ONLY: m['errors.top_page_move_public_only'],
  // authority cutover (RFC-0026 §14)
  AUTHORIZATION_FROZEN: m['errors.authorization_frozen'],
  // artifact (RFC-0020) — the primary UI path (`use-admin-artifact.ts`'s
  // `mapValidationError`) already localizes the single known `reason` via
  // its own message key; this is the fallback for any other caller.
  ARTIFACT_SETTINGS_REJECTED: m['errors.artifact_settings_rejected'],
  ARTIFACT_WRITE_REJECTED: m['errors.artifact_write_rejected'],
  // web doesn't call this route yet, but the code is a valid server
  // response so the exhaustive map must cover it.
  ARTIFACT_URL_UNAVAILABLE: m['errors.artifact_url_unavailable'],
} satisfies Record<ErrorCode, MessageFn>;

const isKnownCode = (code: string): code is ErrorCode => code in ERROR_MESSAGE_KEYS;

/**
 * Resolve a localized message for a server error `code`.
 *
 * - Known code -> its paraglide message (in the active locale).
 * - Unknown / missing code -> `fallback` (the server English `message`),
 *   or a generic localized "unexpected error" string when no fallback given.
 */
export function errorMessage(code?: string, fallback?: string): string {
  if (code && isKnownCode(code)) {
    return ERROR_MESSAGE_KEYS[code]();
  }
  return fallback || m['errors.unknown']();
}
