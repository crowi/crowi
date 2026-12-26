'use client';

import type { UpdateWikiGuidelinesRequest, WikiGuidelinesResponse } from '@crowi/api-contract';
import { apiClient } from './api-client';
import { createAdminSettingsHooks } from './admin-settings-factory';

export const wikiGuidelinesKeys = {
  all: ['wiki-guidelines'] as const,
};

// Read through `GET /wiki-guidelines` (any `pages:read` session); write through the admin-only PUT. A successful PUT seeds the same query key, so the form re-baselines on the server's resolved value.
const hooks = createAdminSettingsHooks<WikiGuidelinesResponse, UpdateWikiGuidelinesRequest>({
  queryKey: wikiGuidelinesKeys.all,
  fetch: () => apiClient['wiki-guidelines'].$get(),
  update: (body) => apiClient.admin['wiki-guidelines'].$put({ json: body }),
  fetchErrorMessage: 'Failed to fetch the wiki guidelines',
  updateErrorMessage: 'Failed to update the wiki guidelines',
});

export const useWikiGuidelines = hooks.useGet;
export const useUpdateWikiGuidelines = hooks.useUpdate;
