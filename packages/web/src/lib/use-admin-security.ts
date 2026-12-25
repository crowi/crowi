'use client';

import {
  type PasswordSignInScope,
  type PasswordSignInStatusResponse,
  type SecuritySettings,
  type TwoFactorRequirementResponse,
  type UpdateSecuritySettingsRequest,
  ValidationErrorSchema,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { adminSecurityKeys } from './admin-security-keys';
import { createAdminSettingsHooks } from './admin-settings-factory';
import { apiClient } from './api-client';
import { errorMessage } from './error-message';
import { twoFactorKeys } from './two-factor-keys';
import { adminAppSettingsKeys } from './use-admin-app-settings';
import { adminAuthProviderKeys } from './use-admin-auth-providers';
import { appInfoKeys } from './use-app-info';

/**
 * RFC-0006 Phase 4 Batch 9 — switched from `apiClient.admin.security.*`
 * (ts-rest) to `apiClient.admin.security.$method` (`createClient`). Wire
 * payload unchanged.
 *
 * feature-renderer-plugin-boundary Phase 3 — a successful PUT
 * invalidates the shared `useAppInfo()` query (`appInfoKeys.all`) so the
 * `link-card` capability (and therefore the editor affordance / preview
 * gating that reads it) picks up a `linkCardEnabled` flip immediately,
 * spec §6.3.
 */
const hooks = createAdminSettingsHooks<SecuritySettings, UpdateSecuritySettingsRequest>({
  queryKey: adminSecurityKeys.all,
  fetch: () => apiClient.admin.security.$get(),
  update: (body) => apiClient.admin.security.$put({ json: body }),
  fetchErrorMessage: 'Failed to fetch security settings',
  updateErrorMessage: 'Failed to update security settings',
  mapValidationError: (body) => {
    if (body.error.code === 'NO_USABLE_PROVIDER' || body.error.code === 'PASSWORD_SIGN_IN_ADMINS_ONLY') return new Error(errorMessage(body.error.code));
    const parsed = ValidationErrorSchema.safeParse(body);
    const entries = parsed.success ? parsed.data.error.details?.fieldErrors.trustedProxyCidrs : undefined;
    return new Error(entries ? m['admin.security.invalid_trusted_proxy_cidrs']({ entries: entries.join(', ') }) : m['admin.security.failed_to_save']());
  },
  onUpdateSuccess: (_data, queryClient) => {
    queryClient.invalidateQueries({ queryKey: appInfoKeys.all });
    // registrationMode on the App settings page is read from this same
    // config key; without this, a stale App page (staleTime 5min,
    // refetchOnWindowFocus off) keeps showing the mode from before the save.
    queryClient.invalidateQueries({ queryKey: adminAppSettingsKeys.settings });
  },
});

export const useAdminSecuritySettings = hooks.useGet;
export const useUpdateAdminSecuritySettings = hooks.useUpdate;

async function requirementError(response: { json: () => Promise<unknown> }, fallback: () => string): Promise<Error> {
  const body = (await response.json().catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined;
  return new Error(body?.error?.code ? errorMessage(body.error.code, body.error.message) : fallback());
}

export function useTwoFactorRequirement() {
  return useQuery({
    queryKey: adminSecurityKeys.twoFactorRequirement,
    // Recent sign-in ages while the page is open.
    staleTime: 0,
    queryFn: async (): Promise<TwoFactorRequirementResponse> => {
      const response = await apiClient.admin.security['two-factor-requirement'].$get();
      if (response.status !== 200) throw await requirementError(response, () => m['admin.auth.failed_to_load']());
      return response.json();
    },
  });
}

export function useUpdateTwoFactorRequirement() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (required: boolean): Promise<TwoFactorRequirementResponse> => {
      const response = await apiClient.admin.security['two-factor-requirement'].$put({ json: { required } });
      if (response.status !== 200) throw await requirementError(response, () => m['admin.security.failed_to_save']());
      return response.json();
    },
    // A refusal means what is shown is out of date as well.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: adminSecurityKeys.twoFactorRequirement });
      void queryClient.invalidateQueries({ queryKey: twoFactorKeys.status() });
    },
  });
}

export function useAdminPasswordSignIn() {
  return useQuery({
    queryKey: adminSecurityKeys.passwordSignIn,
    // The counts have to be current.
    staleTime: 0,
    queryFn: async (): Promise<PasswordSignInStatusResponse> => {
      const response = await apiClient.admin.auth['password-sign-in'].$get();
      if (response.status !== 200) throw await requirementError(response, () => m['admin.auth.failed_to_load']());
      return response.json();
    },
  });
}

export function useUpdateAdminPasswordSignIn() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (scope: PasswordSignInScope): Promise<PasswordSignInStatusResponse> => {
      const response = await apiClient.admin.auth['password-sign-in'].$put({ json: { scope } });
      if (response.status !== 200) throw await requirementError(response, () => m['admin.security.failed_to_save']());
      return response.json();
    },
    // Saving also fixes the registration methods; a refusal means what is shown is out of date.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: adminSecurityKeys.passwordSignIn });
      void queryClient.invalidateQueries({ queryKey: adminSecurityKeys.all, exact: true });
      void queryClient.invalidateQueries({ queryKey: adminAuthProviderKeys.list() });
      void queryClient.invalidateQueries({ queryKey: appInfoKeys.all });
    },
  });
}
