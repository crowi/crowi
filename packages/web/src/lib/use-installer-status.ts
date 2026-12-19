'use client';

import { useQuery } from '@tanstack/react-query';
import { apiClient } from './api-client';

/**
 * Set once this browser has seen the instance installed. Installation cannot be undone, so a browser that has the
 * flag never needs to ask again; checking it inside the query (not only in the gate's render) also covers the
 * hydration render, where the gate still sees the server's "unknown" snapshot.
 */
export const INSTALLED_FLAG = 'crowi:installed';

/** A browser that refuses storage access simply asks the server. */
function readInstalledFlag(): boolean {
  try {
    return localStorage.getItem(INSTALLED_FLAG) === '1';
  } catch {
    return false;
  }
}

export const installerStatusKeys = {
  all: ['installer', 'status'] as const,
};

/**
 * `GET /installer` — migrated from ts-rest to Hono in RFC-0006 Phase 4
 * Batch 1. The wire payload is unchanged (`{ status: 'installer_required'
 * | 'already_installed' }`), so the consumer-facing return type stays
 * the same; we just call the typed `apiClient` client instead of the
 * legacy `apiClient.installer.getStatus()` and check `response.ok`
 * directly.
 */
export function useInstallerStatus() {
  return useQuery({
    queryKey: installerStatusKeys.all,
    queryFn: async () => {
      if (readInstalledFlag()) return { status: 'already_installed' as const };
      const response = await apiClient.installer.$get();
      if (!response.ok) {
        throw new Error('Failed to fetch installer status');
      }
      return response.json();
    },
    // Installation is a one-time, irreversible event; never refetch within a session.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}
