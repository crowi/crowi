'use client';

import { apiClient } from './api-client';
import { createAdminSettingsHooks } from './admin-settings-factory';
import { errorMessage } from './error-message';
import { appInfoKeys } from './use-app-info';
import { adminAppSettingsKeys } from './use-admin-app-settings';
import { type SecuritySettings, type UpdateSecuritySettingsRequest, ValidationErrorSchema } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';

export const adminSecurityKeys = {
  all: ['admin', 'security'] as const,
};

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
    if (body.error.code === 'NO_USABLE_PROVIDER') return new Error(errorMessage(body.error.code));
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
