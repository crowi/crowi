'use client';

import type {
  AdminUserMutationResponse,
  DeleteAdminUserResponse,
  EditAdminUserRequest,
  InviteUsersRequest,
  InviteUsersResponse,
  ListAdminUsersResponse,
  PendingUsersCountResponse,
  ResetPasswordResponse,
  ResetTwoFactorResponse,
  UnlinkUserIdentityResponse,
  UpdateAdminUserEmailRequest,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { apiClient } from './api-client';
import { errorMessage } from './error-message';

export interface UseAdminUsersParams {
  q?: string;
  /** Numeric user-status filter (see UserStatusEnum); used by the approval queue. */
  status?: number;
  page?: number;
  limit?: number;
}

export const adminUsersKeys = {
  all: ['admin', 'users'] as const,
  list: (params: UseAdminUsersParams) => [...adminUsersKeys.lists(), params.q ?? '', params.status ?? '', params.page ?? 1, params.limit ?? 50] as const,
  lists: () => [...adminUsersKeys.all, 'list'] as const,
  pendingCount: () => [...adminUsersKeys.all, 'pending-count'] as const,
};

/**
 * Thrown by edit / update-email hooks on 409 so the calling form can map the
 * failure onto the email field instead of a global toast.
 */
export class EmailConflictError extends Error {
  constructor(message?: string) {
    super(message ?? m['admin.users.action.email_conflict']());
    this.name = 'EmailConflictError';
  }
}

const readWireError = async (response: Response): Promise<{ code?: string; message?: string }> => {
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } } | null;
    const { code, message } = body?.error ?? {};
    return { code: typeof code === 'string' ? code : undefined, message: typeof message === 'string' ? message : undefined };
  } catch {
    return {};
  }
};

const ADMIN_MAIL_ERROR_MESSAGES = {
  MAIL_NOT_CONFIGURED: () => m['admin.users.action.mail_not_configured'](),
  CLIENT_URL_NOT_CONFIGURED: () => m['admin.users.action.client_url_not_configured'](),
  MAIL_DELIVERY_FAILED: () => m['admin.users.action.reset_password_mail_failed'](),
};

/** A refusal or failure to do with mail, which the screens show in their own words rather than the wire message. */
export class AdminMailError extends Error {
  readonly code: keyof typeof ADMIN_MAIL_ERROR_MESSAGES;
  constructor(code: AdminMailError['code']) {
    super(ADMIN_MAIL_ERROR_MESSAGES[code]());
    this.name = 'AdminMailError';
    this.code = code;
  }
}

const isAdminMailErrorCode = (code: string | undefined): code is AdminMailError['code'] => code !== undefined && Object.hasOwn(ADMIN_MAIL_ERROR_MESSAGES, code);

const throwAdminUserError = async (response: Response, fallback: string): Promise<never> => {
  const { code, message: wire } = await readWireError(response);
  if (isAdminMailErrorCode(code)) {
    throw new AdminMailError(code);
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(wire ?? m['errors.unauthorized']());
  }
  if (response.status === 404) {
    throw new Error(wire ?? m['admin.users.action.user_not_found']());
  }
  throw new Error(wire ?? fallback);
};

const throwAdminUserEditError = async (response: Response, fallback: string): Promise<never> => {
  const { message: wire } = await readWireError(response);
  if (response.status === 409) {
    throw new EmailConflictError(wire ?? m['admin.users.action.email_conflict']());
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(wire ?? m['errors.unauthorized']());
  }
  if (response.status === 404) {
    throw new Error(wire ?? m['admin.users.action.user_not_found']());
  }
  throw new Error(wire ?? fallback);
};

/**
 * RFC-0006 Phase 4 Batch 9 — switched from `apiClient.admin.users.*`
 * (ts-rest) to `apiClient.admin.users.*.$method` (`createClient`). Wire
 * payload byte-identical; 409 still surfaces `EmailConflictError`.
 */
export async function fetchAdminUsers(params: UseAdminUsersParams): Promise<ListAdminUsersResponse> {
  const toQ = (v: number | undefined) => (v === undefined ? undefined : String(v));
  const response = await apiClient.admin.users.$get({
    query: {
      q: params.q,
      status: toQ(params.status),
      page: toQ(params.page),
      limit: toQ(params.limit),
    },
  });
  if (response.status === 200) return (await response.json()) as ListAdminUsersResponse;
  return throwAdminUserError(response, 'Failed to fetch users');
}

export function useAdminUsers(params: UseAdminUsersParams) {
  return useQuery({
    queryKey: adminUsersKeys.list(params),
    queryFn: () => fetchAdminUsers(params),
    placeholderData: keepPreviousData,
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useInviteAdminUsers() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: InviteUsersRequest): Promise<InviteUsersResponse> => {
      const response = await apiClient.admin.users.invite.$post({ json: body });
      if (response.status === 200) return (await response.json()) as InviteUsersResponse;
      return throwAdminUserError(response, m['admin.users.action.invite_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
    },
  });
}

export function useEditAdminUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { id: string; body: EditAdminUserRequest }): Promise<AdminUserMutationResponse> => {
      const response = await apiClient.admin.users[':id'].$patch({
        param: { id: params.id },
        json: params.body,
      });
      if (response.status === 200) return (await response.json()) as AdminUserMutationResponse;
      return throwAdminUserEditError(response, m['admin.users.action.edit_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
    },
  });
}

export function useToggleAdminRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { id: string; nextAdmin: boolean }): Promise<AdminUserMutationResponse> => {
      const response = params.nextAdmin
        ? await apiClient.admin.users[':id'].admin.$put({ param: { id: params.id } })
        : await apiClient.admin.users[':id'].admin.$delete({ param: { id: params.id } });
      if (response.status === 200) return (await response.json()) as AdminUserMutationResponse;
      return throwAdminUserError(response, m['admin.users.action.role_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
    },
  });
}

export function useToggleAdminStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { id: string; nextStatus: 'active' | 'suspended' }): Promise<AdminUserMutationResponse> => {
      const response =
        params.nextStatus === 'active'
          ? await apiClient.admin.users[':id'].status.active.$put({ param: { id: params.id } })
          : await apiClient.admin.users[':id'].status.suspended.$put({ param: { id: params.id } });
      if (response.status === 200) return (await response.json()) as AdminUserMutationResponse;
      return throwAdminUserError(response, m['admin.users.action.status_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
    },
  });
}

/**
 * No `invalidateQueries` on success: a password reset doesn't change any
 * field that the list view shows, so refetching is wasted bandwidth.
 */
export function useResetAdminUserPassword() {
  return useMutation({
    mutationFn: async (params: { id: string }): Promise<ResetPasswordResponse> => {
      const response = await apiClient.admin.users[':id']['reset-password'].$post({
        param: { id: params.id },
      });
      if (response.status === 200) return (await response.json()) as ResetPasswordResponse;
      return throwAdminUserError(response, m['admin.users.action.reset_password_failed']());
    },
  });
}

/**
 * What came of removing a user's second factors. `unknown` means the request may or may not have taken effect
 * (network failure, timeout or a server error), so nothing is claimed either way.
 */
export type ResetTwoFactorOutcome =
  | { kind: 'done'; result: ResetTwoFactorResponse }
  | { kind: 'recent-auth-required' }
  | { kind: 'self' }
  | { kind: 'not-found' }
  | { kind: 'refused'; message: string }
  | { kind: 'unknown' };

async function resetTwoFactor({ id, reason }: { id: string; reason: string }): Promise<ResetTwoFactorOutcome> {
  try {
    const response = await apiClient.admin.users[':id']['reset-two-factor'].$post({ param: { id }, json: { reason } });
    if (response.status === 200) return { kind: 'done', result: (await response.json()) as ResetTwoFactorResponse };
    if (response.status >= 500) return { kind: 'unknown' };
    const { code, message } = await readWireError(response);
    if (code === 'PASSKEY_RECENT_AUTH_REQUIRED') return { kind: 'recent-auth-required' };
    if (code === 'CANNOT_RESET_SELF') return { kind: 'self' };
    if (response.status === 404) return { kind: 'not-found' };
    return { kind: 'refused', message: errorMessage(code, message) };
  } catch {
    return { kind: 'unknown' };
  }
}

export function useResetAdminUserTwoFactor() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resetTwoFactor,
    onSuccess: (outcome) => {
      if (outcome.kind === 'done' || outcome.kind === 'not-found' || outcome.kind === 'unknown') {
        void queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
      }
    },
  });
}

/**
 * Re-issues an invite token and resends the invitation email for an INVITED
 * user. The API rejects non-invited users with 409 and a missing user with
 * 404; both surface as plain errors so the caller can show an inline message.
 *
 * No `invalidateQueries`: a resend re-issues the token + mail but changes no
 * field the list view shows, so refetching is wasted bandwidth (mirrors
 * `useResetAdminUserPassword`).
 */
export function useResendAdminInvite() {
  return useMutation({
    mutationFn: async (params: { id: string }): Promise<AdminUserMutationResponse> => {
      const response = await apiClient.admin.users[':id']['resend-invite'].$post({
        param: { id: params.id },
      });
      if (response.status === 200) return (await response.json()) as AdminUserMutationResponse;
      return throwAdminUserError(response, m['admin.users.action.resend_invite_failed']());
    },
  });
}

export function useUpdateAdminUserEmail() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { id: string; body: UpdateAdminUserEmailRequest }): Promise<AdminUserMutationResponse> => {
      const response = await apiClient.admin.users[':id'].email.$put({
        param: { id: params.id },
        json: params.body,
      });
      if (response.status === 200) return (await response.json()) as AdminUserMutationResponse;
      return throwAdminUserEditError(response, m['admin.users.action.update_email_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
    },
  });
}

/**
 * Disconnects a user's federated identity for one provider (admin-initiated).
 *
 * Deliberately NOT optimistic, same reasoning as the self-service
 * `useUnlinkAuthProvider`: the server can refuse (self / password-auth
 * disabled), and the row's icon/lock should only change once it actually
 * has. The server-issued `message` is surfaced verbatim — it already
 * carries a specific, actionable reason (no generic per-code mapping here,
 * mirroring `useEditAdminUser`'s error handling below).
 */
export function useUnlinkAdminUserIdentity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { id: string; provider: string }): Promise<UnlinkUserIdentityResponse> => {
      const response = await apiClient.admin.users[':id'].identities[':provider'].$delete({
        param: { id: params.id, provider: params.provider },
      });
      if (response.status === 200) return (await response.json()) as UnlinkUserIdentityResponse;
      return throwAdminUserError(response, m['admin.users.action.unlink_identity_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
    },
  });
}

/**
 * Physically removes an INVITED user. The API rejects non-invited users with
 * 409; we surface that as a plain error so the caller can show a toast.
 */
export function useDeleteAdminUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { id: string }): Promise<DeleteAdminUserResponse> => {
      const response = await apiClient.admin.users[':id'].$delete({ param: { id: params.id } });
      if (response.status === 200) return (await response.json()) as DeleteAdminUserResponse;
      return throwAdminUserError(response, m['admin.users.action.delete_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
    },
  });
}

/**
 * Number of users awaiting admin approval (status REGISTERED), for the sidebar
 * badges. A sign-up happens in someone else's browser, so nothing in this tab
 * invalidates the count: it is refetched on navigation and on window focus,
 * with a 60s poll for a tab left open.
 *
 * React Query's own `refetchOnWindowFocus` follows `visibilitychange`, which
 * does not fire when returning from another window beside this one, and the
 * sidebars stay mounted across navigations, so neither case is covered by the
 * query options.
 */
export function useAdminPendingUsersCount({ enabled = true }: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient();
  const pathname = usePathname();

  const query = useQuery({
    queryKey: adminUsersKeys.pendingCount(),
    queryFn: async (): Promise<PendingUsersCountResponse> => {
      const response = await apiClient.admin.users['pending-count'].$get();
      if (response.status !== 200) return throwAdminUserError(response, 'Failed to fetch pending user count');
      const next = (await response.json()) as PendingUsersCountResponse;
      // A cached user list would otherwise contradict the badge that leads to it.
      const previous = queryClient.getQueryData<PendingUsersCountResponse>(adminUsersKeys.pendingCount());
      if (previous && previous.count !== next.count) {
        queryClient.invalidateQueries({ queryKey: adminUsersKeys.lists() });
      }
      return next;
    },
    enabled,
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
    refetchOnWindowFocus: true,
  });

  // Declared after useQuery: on mount, only a query that already has its observer counts as active.
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      queryClient.refetchQueries({ queryKey: adminUsersKeys.pendingCount(), type: 'active' }, { cancelRefetch: false });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [enabled, pathname, queryClient]);

  return query;
}

/** A home Page retry that did not finish: still pending, or blocked by something an administrator must fix first. */
export class UserHomeRetryError extends Error {
  readonly state: 'pending' | 'blocked';
  readonly code: string | null;
  constructor(state: 'pending' | 'blocked', code: string | null, message: string) {
    super(message);
    this.name = 'UserHomeRetryError';
    this.state = state;
    this.code = code;
  }
}

/**
 * Prepare a user's home Page again (RFC-0026 S-2). Only a 200 is done; a 202 is pending and a 409 is blocked, both
 * surfaced as {@link UserHomeRetryError} so the caller never reports them as finished. The list is refreshed either way.
 */
export function useRetryUserHome() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { id: string }): Promise<{ state: 'done' }> => {
      const response = await apiClient.admin.users[':id'].home.retry.$post({ param: { id: params.id } });
      if (response.status === 200) return { state: 'done' };
      if (response.status === 202) {
        const body = (await response.json()) as { code: string | null };
        throw new UserHomeRetryError('pending', body.code, m['admin.users.home.retry_pending']());
      }
      if (response.status === 409) {
        const body = (await response.json()) as { error: { code: string } };
        throw new UserHomeRetryError('blocked', body.error.code, m['admin.users.home.retry_blocked']());
      }
      return throwAdminUserError(response, m['admin.users.home.retry_failed']());
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: adminUsersKeys.all });
    },
  });
}
