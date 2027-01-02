'use client';

import type {
  AdminSearchMissQueryList,
  AdminSearchMissSettings,
  DeleteAdminSearchMissQueriesResponse,
  UpdateAdminSearchMissSettingsRequest,
} from '@crowi/api-contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from './api-client';

export const adminSearchMissKeys = {
  all: ['admin', 'search-misses'] as const,
  settings: () => [...adminSearchMissKeys.all, 'settings'] as const,
  queries: (zeroOnly: boolean, limit: number) => [...adminSearchMissKeys.all, 'queries', zeroOnly, limit] as const,
};

const readResponse = async <T>(response: Response, fallback: string): Promise<T> => {
  if (response.status === 200) return (await response.json()) as T;
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Error(body?.error?.message ?? fallback);
};

export function useAdminSearchMissSettings() {
  return useQuery<AdminSearchMissSettings, Error>({
    queryKey: adminSearchMissKeys.settings(),
    queryFn: async () => readResponse(await apiClient.admin['search-misses'].$get(), 'Failed to fetch the recording settings'),
    refetchOnWindowFocus: false,
  });
}

export function useUpdateAdminSearchMissSettings() {
  const queryClient = useQueryClient();
  return useMutation<AdminSearchMissSettings, Error, UpdateAdminSearchMissSettingsRequest>({
    mutationFn: async (json) => readResponse(await apiClient.admin['search-misses'].$put({ json }), 'Failed to update the recording settings'),
    // Also after a failure: a failed save may have stored the settings already.
    onSettled: () => queryClient.invalidateQueries({ queryKey: adminSearchMissKeys.all }),
  });
}

export function useAdminSearchMissQueries(zeroOnly: boolean, limit: number) {
  return useQuery<AdminSearchMissQueryList, Error>({
    queryKey: adminSearchMissKeys.queries(zeroOnly, limit),
    queryFn: async () =>
      readResponse(
        await apiClient.admin['search-misses'].queries.$get({ query: { zeroOnly: String(zeroOnly), limit: String(limit) } }),
        'Failed to fetch the recorded queries',
      ),
    refetchOnWindowFocus: false,
  });
}

export function useDeleteAdminSearchMissQueries() {
  const queryClient = useQueryClient();
  return useMutation<DeleteAdminSearchMissQueriesResponse, Error, void>({
    mutationFn: async () => readResponse(await apiClient.admin['search-misses'].queries.$delete(), 'Failed to delete the recorded queries'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: adminSearchMissKeys.all }),
  });
}
