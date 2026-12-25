'use client';

import type { AuthProvider, ExternalDirectoryUnavailableError, ExternalRolesResponse, ListAuthProvidersResponse, SyncRunResult } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { adminSecurityKeys } from './admin-security-keys';
import { apiClient, apiFetchWithTimeout } from './api-client';
import { errorMessage } from './error-message';
import { adminAccessKeys, adminRoleKeys } from './use-admin-access';
import { appInfoKeys } from './use-app-info';
import { authProviderKeys } from './use-auth-providers';

export const adminAuthProviderKeys = {
  all: ['admin', 'auth-providers'] as const,
  list: () => [...adminAuthProviderKeys.all, 'list'] as const,
  externalRoles: (name: string) => [...adminAuthProviderKeys.all, 'external-roles', name] as const,
};

/** A sync run keeps starting users for 25 s and answers within about 40 s, past the client's default timeout. */
const SYNC_RUN_TIMEOUT_MS = 60_000;

export type ExternalDirectoryReason = ExternalDirectoryUnavailableError['error']['details']['reason'];

const DIRECTORY_REASON_TEXT = {
  'not-configured': m['admin.auth_providers.reason_not_configured'],
  unreachable: m['admin.auth_providers.reason_unreachable'],
  'auth-failed': m['admin.auth_providers.reason_auth_failed'],
  'resource-missing': m['admin.auth_providers.reason_resource_missing'],
  'rate-limited': m['admin.auth_providers.reason_rate_limited'],
  malformed: m['admin.auth_providers.reason_malformed'],
  unknown: m['admin.auth_providers.reason_unknown'],
  'not-role-syncing': m['admin.auth_providers.reason_not_role_syncing'],
  'no-directory': m['admin.auth_providers.reason_no_directory'],
} satisfies Record<ExternalDirectoryReason, () => string>;

export const directoryReasonText = (reason: ExternalDirectoryReason): string => DIRECTORY_REASON_TEXT[reason]();

type WireError = { error?: { code?: string; message?: string; details?: { reason?: ExternalDirectoryReason } } };

export class AuthProviderRequestError extends Error {
  /** Why the provider's members could not be looked up, on a 409. */
  readonly reason?: ExternalDirectoryReason;
  constructor(
    message: string,
    reason?: ExternalDirectoryReason,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'AuthProviderRequestError';
    this.reason = reason;
  }
}

export async function requestError(response: { json: () => Promise<unknown> }): Promise<AuthProviderRequestError> {
  const body = (await response.json().catch(() => null)) as WireError | null;
  return new AuthProviderRequestError(errorMessage(body?.error?.code, body?.error?.message), body?.error?.details?.reason, body?.error?.code);
}

export function useAdminAuthProviders() {
  return useQuery<ListAuthProvidersResponse, Error>({
    queryKey: adminAuthProviderKeys.list(),
    queryFn: async () => {
      const response = await apiClient.admin.auth.providers.$get();
      if (response.status === 200) return (await response.json()) as ListAuthProvidersResponse;
      throw await requestError(response);
    },
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

/** Switches a provider on or off. The public list, `/app/info` and the password sign-in conditions follow from it. */
export function useSetAuthProviderEnabled() {
  const queryClient = useQueryClient();
  return useMutation<AuthProvider, Error, { name: string; enabled: boolean }>({
    mutationFn: async ({ name, enabled }) => {
      const response = await apiClient.admin.auth.providers[':name'].$patch({ param: { name }, json: { enabled } });
      if (response.status === 200) return (await response.json()) as AuthProvider;
      throw await requestError(response);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: adminAuthProviderKeys.list() });
      void queryClient.invalidateQueries({ queryKey: authProviderKeys.list() });
      void queryClient.invalidateQueries({ queryKey: appInfoKeys.all });
      void queryClient.invalidateQueries({ queryKey: adminSecurityKeys.passwordSignIn });
    },
  });
}

export function useExternalRoles(name: string, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<ExternalRolesResponse, Error>({
    queryKey: adminAuthProviderKeys.externalRoles(name),
    queryFn: async () => {
      const response = await apiClient.admin.auth.providers[':name']['external-roles'].$get({ param: { name } });
      if (response.status === 200) return (await response.json()) as ExternalRolesResponse;
      throw await requestError(response);
    },
    enabled,
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

/** "Sync now". `after` is the `next` of the previous run; empty or omitted starts from the beginning. */
export function useSyncRun(name: string) {
  const queryClient = useQueryClient();
  return useMutation<SyncRunResult, Error, { after?: string }>({
    mutationFn: async ({ after }) => {
      const response = await apiClient.admin.auth.providers[':name']['sync-runs'].$post(
        { param: { name }, json: after ? { after } : {} },
        { fetch: apiFetchWithTimeout(SYNC_RUN_TIMEOUT_MS) },
      );
      if (response.status === 200) return (await response.json()) as SyncRunResult;
      throw await requestError(response);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: adminRoleKeys.all });
      void queryClient.invalidateQueries({ queryKey: [...adminAccessKeys.all, 'audit'] });
    },
  });
}
