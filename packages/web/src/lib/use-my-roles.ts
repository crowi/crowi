'use client';

import type { MyRolesResponse } from '@crowi/api-contract';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from './api-client';

export const myRolesKeys = {
  all: ['me', 'roles'] as const,
};

/** The active Roles the signed-in user is an explicit member of: what a page manager may bind by name. */
export function useMyRoles(opts: { enabled: boolean }) {
  return useQuery({
    queryKey: myRolesKeys.all,
    queryFn: async (): Promise<MyRolesResponse['roles']> => {
      const response = await apiClient.me.roles.$get();
      if (response.status !== 200) throw new Error('Failed to load your roles');
      return ((await response.json()) as MyRolesResponse).roles;
    },
    enabled: opts.enabled,
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
  });
}
