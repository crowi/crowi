/**
 * RFC-0006 Phase 4 Batch 9 — `admin.users` sub-contract ported to
 * `@hono/zod-openapi` route definitions.
 *
 * 10 endpoints:
 *   GET    /admin/users                            (listUsers)
 *   GET    /admin/users/search                     (searchUsersByEmail)
 *   POST   /admin/users/invite                     (inviteUsers)
 *   PATCH  /admin/users/{id}                       (editUser)
 *   PUT    /admin/users/{id}/admin                 (makeAdmin)
 *   DELETE /admin/users/{id}/admin                 (removeFromAdmin)
 *   PUT    /admin/users/{id}/status/active         (activateUser)
 *   PUT    /admin/users/{id}/status/suspended      (suspendUser)
 *   POST   /admin/users/{id}/reset-password        (resetPassword)
 *   PUT    /admin/users/{id}/email                 (updateUserEmail)
 *
 * Auth + install:
 *   - The handler installs `createJwtAdminRequired(crowi)` broadly on
 *     `/admin/users/*` plus the bare `/admin/users` path.
 */
import { createRoute, z } from '@hono/zod-openapi';

import {
  AdminUserIdentityParamSchema,
  AdminUserIdParamSchema,
  AdminUserMutationResponseSchema,
  DeleteAdminUserResponseSchema,
  EditAdminUserRequestSchema,
  EmailLockedByFederatedIdentityErrorSchema,
  InviteUsersRequestSchema,
  InviteUsersResponseSchema,
  ListAdminUsersRequestSchema,
  ListAdminUsersResponseSchema,
  MailDeliveryFailedErrorSchema,
  CannotResetSelfErrorSchema,
  ClientUrlNotConfiguredErrorSchema,
  MailNotConfiguredErrorSchema,
  PendingUsersCountResponseSchema,
  ResetPasswordResponseSchema,
  ResetTwoFactorRequestSchema,
  ResetTwoFactorResponseSchema,
  RetryUserHomeBlockedErrorSchema,
  RetryUserHomeResponseSchema,
  SearchAdminUsersByEmailRequestSchema,
  SearchAdminUsersByEmailResponseSchema,
  UnlinkUserIdentityConflictErrorSchema,
  UnlinkUserIdentityNotFoundErrorSchema,
  UnlinkUserIdentityResponseSchema,
  UpdateAdminUserEmailRequestSchema,
} from '../../schemas/admin/users';
import {
  AdminRequiredErrorSchema,
  ApiErrorSchema,
  AuthenticationRequiredErrorSchema,
  ConflictErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
  ValidationErrorSchema,
} from '../../schemas/common';
import { PasskeyErrorSchema } from '../../schemas/passkeys';

export const listUsersRoute = createRoute({
  method: 'get',
  path: '/admin/users',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'List users with optional search (q) and pagination (page, limit)',
  request: {
    query: ListAdminUsersRequestSchema,
  },
  responses: {
    200: {
      description: 'Paginated user list',
      content: { 'application/json': { schema: ListAdminUsersResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const searchUsersByEmailRoute = createRoute({
  method: 'get',
  path: '/admin/users/search',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Email substring search for autocomplete-style UIs (max 51 results)',
  request: {
    query: SearchAdminUsersByEmailRequestSchema,
  },
  responses: {
    200: {
      description: 'Matching users (capped at 51)',
      content: { 'application/json': { schema: SearchAdminUsersByEmailResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const inviteUsersRoute = createRoute({
  method: 'post',
  path: '/admin/users/invite',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Invite a batch of users by email and mail each an invitation; returns per-email status',
  request: {
    body: {
      content: { 'application/json': { schema: InviteUsersRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Per-email status (created / exists / failed)',
      content: { 'application/json': { schema: InviteUsersResponseSchema } },
    },
    400: {
      description: 'Validation error',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    409: {
      description: 'Mail is not configured; nobody was created',
      content: { 'application/json': { schema: MailNotConfiguredErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const editUserRoute = createRoute({
  method: 'patch',
  path: '/admin/users/{id}',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: "Update a user's name (email changes go through PUT /admin/users/{id}/email)",
  request: {
    params: AdminUserIdParamSchema,
    body: {
      content: { 'application/json': { schema: EditAdminUserRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Updated user',
      content: { 'application/json': { schema: AdminUserMutationResponseSchema } },
    },
    400: {
      description: 'Validation error',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const makeAdminRoute = createRoute({
  method: 'put',
  path: '/admin/users/{id}/admin',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Grant admin permission to a user',
  request: {
    params: AdminUserIdParamSchema,
  },
  responses: {
    200: {
      description: 'Updated user',
      content: { 'application/json': { schema: AdminUserMutationResponseSchema } },
    },
    400: {
      description: 'Invalid id',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    409: {
      description: 'ADMIN_PASSWORD_REQUIRED (password sign-in is for administrators only and the user has no password; nothing was saved)',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const removeFromAdminRoute = createRoute({
  method: 'delete',
  path: '/admin/users/{id}/admin',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Revoke admin permission from a user',
  request: {
    params: AdminUserIdParamSchema,
  },
  responses: {
    200: {
      description: 'Updated user',
      content: { 'application/json': { schema: AdminUserMutationResponseSchema } },
    },
    400: {
      description: 'Invalid id',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const activateUserRoute = createRoute({
  method: 'put',
  path: '/admin/users/{id}/status/active',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Activate a user (status -> ACTIVE)',
  request: {
    params: AdminUserIdParamSchema,
  },
  responses: {
    200: {
      description: 'Updated user',
      content: { 'application/json': { schema: AdminUserMutationResponseSchema } },
    },
    400: {
      description: 'Invalid id',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    409: {
      description: 'An imported user still has the placeholder address; set a real email address first',
      content: { 'application/json': { schema: ConflictErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const suspendUserRoute = createRoute({
  method: 'put',
  path: '/admin/users/{id}/status/suspended',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Suspend a user (status -> SUSPENDED)',
  request: {
    params: AdminUserIdParamSchema,
  },
  responses: {
    200: {
      description: 'Updated user',
      content: { 'application/json': { schema: AdminUserMutationResponseSchema } },
    },
    400: {
      description: 'Invalid id',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const resetPasswordRoute = createRoute({
  method: 'post',
  path: '/admin/users/{id}/reset-password',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Mail a user a password-reset link, sign them out and disable their password',
  description:
    "The link goes only to the user's own address. The user is signed out of every web session, their current password stops working and earlier reset links stop working.",
  request: {
    params: AdminUserIdParamSchema,
  },
  responses: {
    200: {
      description: 'The reset link was mailed',
      content: { 'application/json': { schema: ResetPasswordResponseSchema } },
    },
    400: {
      description: 'Invalid id',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    409: {
      description:
        'Refused: the target is the operating admin themself (CANNOT_RESET_SELF), mail is not configured (MAIL_NOT_CONFIGURED), CLIENT_URL is not set (CLIENT_URL_NOT_CONFIGURED), or the user is not active or still has a reserved address (CONFLICT)',
      content: {
        'application/json': {
          schema: z.union([CannotResetSelfErrorSchema, MailNotConfiguredErrorSchema, ClientUrlNotConfiguredErrorSchema, ConflictErrorSchema]),
        },
      },
    },
    502: {
      description: 'The mail with the reset link could not be sent',
      content: { 'application/json': { schema: MailDeliveryFailedErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const resetTwoFactorRoute = createRoute({
  method: 'post',
  path: '/admin/users/{id}/reset-two-factor',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: "Remove a user's two-factor authentication and passkeys",
  description:
    'Needs a sign-in of the administrator within the last five minutes. The user is signed out everywhere, their personal access tokens and authorized apps stop working, and they are mailed a notice. The password and the account status stay as they are.',
  request: {
    params: AdminUserIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: ResetTwoFactorRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Removed, or nothing to remove (`removed: false`)',
      content: { 'application/json': { schema: ResetTwoFactorResponseSchema } },
    },
    400: {
      description: 'Invalid id or reason',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    409: {
      description: 'Refused: the target is the operating admin themself (CANNOT_RESET_SELF), or the admin has to sign in again (PASSKEY_RECENT_AUTH_REQUIRED)',
      content: { 'application/json': { schema: z.union([CannotResetSelfErrorSchema, PasskeyErrorSchema]) } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const resendInviteRoute = createRoute({
  method: 'post',
  path: '/admin/users/{id}/resend-invite',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Re-issue an invite token and resend the invitation email (INVITED status only)',
  request: {
    params: AdminUserIdParamSchema,
  },
  responses: {
    200: {
      description: 'Invitation email resent; returns the (unchanged) user',
      content: { 'application/json': { schema: AdminUserMutationResponseSchema } },
    },
    400: {
      description: 'Invalid id',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    409: {
      description: 'The user is not in the INVITED status (CONFLICT), or mail is not configured (MAIL_NOT_CONFIGURED)',
      content: { 'application/json': { schema: z.union([ConflictErrorSchema, MailNotConfiguredErrorSchema]) } },
    },
    500: {
      description: 'Internal server error (e.g. the invitation email failed to send)',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const updateUserEmailRoute = createRoute({
  method: 'put',
  path: '/admin/users/{id}/email',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: "Update a user's email address",
  request: {
    params: AdminUserIdParamSchema,
    body: {
      content: { 'application/json': { schema: UpdateAdminUserEmailRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Updated user',
      content: { 'application/json': { schema: AdminUserMutationResponseSchema } },
    },
    400: {
      description: 'Validation error',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    409: {
      description: 'Email already in use by another user, a reserved address, or locked by a linked federated identity',
      content: { 'application/json': { schema: z.union([ConflictErrorSchema, EmailLockedByFederatedIdentityErrorSchema]) } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const unlinkUserIdentityRoute = createRoute({
  method: 'delete',
  path: '/admin/users/{id}/identities/{provider}',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: "Unlink a user's federated identity for a provider (admin-initiated)",
  request: {
    params: AdminUserIdentityParamSchema,
  },
  responses: {
    200: {
      description: 'Identity removed; passwordSetup reports whether a password-reset link was mailed to a user who had no password',
      content: { 'application/json': { schema: UnlinkUserIdentityResponseSchema } },
    },
    400: {
      description: 'Invalid id',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found, or the user has no identity for this provider',
      content: { 'application/json': { schema: UnlinkUserIdentityNotFoundErrorSchema } },
    },
    409: {
      description:
        'Refused: the target is the operating admin themself, password auth is disabled instance-wide, or the target has no password and mail is not configured or CLIENT_URL is not set',
      content: {
        'application/json': { schema: z.union([UnlinkUserIdentityConflictErrorSchema, MailNotConfiguredErrorSchema, ClientUrlNotConfiguredErrorSchema]) },
      },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const pendingUsersCountRoute = createRoute({
  method: 'get',
  path: '/admin/users/pending-count',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Count users awaiting admin approval (status REGISTERED)',
  responses: {
    200: {
      description: 'Pending-approval user count',
      content: { 'application/json': { schema: PendingUsersCountResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const deleteUserRoute = createRoute({
  method: 'delete',
  path: '/admin/users/{id}',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: 'Physically remove a user (INVITED status only)',
  request: {
    params: AdminUserIdParamSchema,
  },
  responses: {
    200: {
      description: 'User removed',
      content: { 'application/json': { schema: DeleteAdminUserResponseSchema } },
    },
    400: {
      description: 'Invalid id',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: NotFoundErrorSchema } },
    },
    409: {
      description: 'User is not in the INVITED status and cannot be physically removed',
      content: { 'application/json': { schema: ConflictErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const retryUserHomeRoute = createRoute({
  method: 'post',
  path: '/admin/users/{id}/home/retry',
  tags: ['admin.users'],
  security: [{ bearerAuth: [] }],
  summary: "Prepare the user's home Page again (RFC-0026 S-2)",
  description:
    "Runs the user's activation side effect once more: the home Page is created, or confirmed, under the user's own activation. The account's own status is not changed.",
  request: {
    params: AdminUserIdParamSchema,
  },
  responses: {
    200: { description: 'The home Page is ready', content: { 'application/json': { schema: RetryUserHomeResponseSchema } } },
    202: { description: 'Still pending; retry later', content: { 'application/json': { schema: RetryUserHomeResponseSchema } } },
    400: { description: 'Invalid id', content: { 'application/json': { schema: ValidationErrorSchema } } },
    401: { description: 'Authentication required', content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } } },
    403: { description: 'Admin permission required', content: { 'application/json': { schema: AdminRequiredErrorSchema } } },
    404: { description: 'User not found, or not an active user', content: { 'application/json': { schema: NotFoundErrorSchema } } },
    409: {
      description: 'Blocked: another Page holds the home path (HOME_PATH_OCCUPIED)',
      content: { 'application/json': { schema: RetryUserHomeBlockedErrorSchema } },
    },
    500: { description: 'Internal server error', content: { 'application/json': { schema: InternalServerErrorSchema } } },
  },
});

export const adminUsersRoutes = {
  listUsersRoute,
  retryUserHomeRoute,
  searchUsersByEmailRoute,
  inviteUsersRoute,
  editUserRoute,
  makeAdminRoute,
  removeFromAdminRoute,
  activateUserRoute,
  suspendUserRoute,
  resetPasswordRoute,
  resetTwoFactorRoute,
  resendInviteRoute,
  updateUserEmailRoute,
  unlinkUserIdentityRoute,
  pendingUsersCountRoute,
  deleteUserRoute,
};

export type {
  AdminPager,
  AdminUserIdentityParam,
  AdminUserIdParam,
  AdminUserListItem,
  AdminUserMutationResponse,
  AdminUserTwoFactor,
  EditAdminUserRequest,
  EmailLockedByFederatedIdentityError,
  InvitedUserResult,
  InviteUsersRequest,
  InviteUsersResponse,
  ListAdminUsersRequest,
  ListAdminUsersResponse,
  MailDeliveryFailedError,
  MailNotConfiguredError,
  ResetPasswordResponse,
  ResetTwoFactorRequest,
  ResetTwoFactorResponse,
  SearchAdminUsersByEmailRequest,
  SearchAdminUsersByEmailResponse,
  UnlinkUserIdentityConflictError,
  UnlinkUserIdentityNotFoundError,
  UnlinkUserIdentityResponse,
  UpdateAdminUserEmailRequest,
} from '../../schemas/admin/users';
