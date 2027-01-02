'use client';

import type {
  AiIntegrationClientRefusedError,
  AiIntegrationClientStatusResponse,
  AiIntegrationRefusalReason,
  AiIntegrationSettingsResponse,
  ListAiIntegrationClientsResponse,
  ListAiIntegrationConnectionsResponse,
  UpdateAiIntegrationPolicyRequest,
  ValidationError,
} from '@crowi/api-contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from './api-client';
import { mcpConnectionKeys } from './use-mcp-connection';
import { oauthSessionKeys } from './use-oauth-sessions';

export const adminAiIntegrationKeys = {
  all: ['admin', 'ai-integrations'] as const,
  settings: ['admin', 'ai-integrations', 'settings'] as const,
  clients: ['admin', 'ai-integrations', 'clients'] as const,
  connections: (clientId: string) => ['admin', 'ai-integrations', 'connections', clientId] as const,
};

/** A refused request. The screens pick their wording from `status`, `reason` and `fieldErrors`, never from a server message. */
export class AiIntegrationRequestError extends Error {
  constructor(
    readonly status: number,
    readonly fieldErrors: Record<string, string[]> = {},
    readonly reason: AiIntegrationRefusalReason | null = null,
  ) {
    super(`AI integrations request failed (${status})`);
    this.name = 'AiIntegrationRequestError';
  }
}

const readOk = async <T>(response: Response): Promise<T> => {
  if (response.status === 200) return (await response.json()) as T;
  const body: unknown = await response.json().catch(() => null);
  const fieldErrors = response.status === 400 ? (body as ValidationError | null)?.error?.details?.fieldErrors : undefined;
  const reason = response.status === 409 ? (body as AiIntegrationClientRefusedError | null)?.error?.reason : undefined;
  throw new AiIntegrationRequestError(response.status, fieldErrors, reason ?? null);
};

const routes = () => apiClient.admin['ai-integrations'];

const fetchSettings = async () => readOk<AiIntegrationSettingsResponse>(await routes().$get());

export function useAdminAiIntegrationSettings() {
  return useQuery({
    queryKey: adminAiIntegrationKeys.settings,
    queryFn: fetchSettings,
    // The form copies these into its own state; a refetch on focus would not reach it.
    refetchOnWindowFocus: false,
  });
}

/** Reads the stored settings now, past the cache, for a form whose save was refused as out of date. */
export function useReloadAdminAiIntegrationSettings() {
  const queryClient = useQueryClient();
  return () => queryClient.fetchQuery({ queryKey: adminAiIntegrationKeys.settings, queryFn: fetchSettings, staleTime: 0 });
}

export function useUpdateAdminAiIntegrationPolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (policy: UpdateAiIntegrationPolicyRequest) => readOk<AiIntegrationSettingsResponse>(await routes().$put({ json: policy })),
    onSuccess: (data) => {
      queryClient.setQueryData(adminAiIntegrationKeys.settings, data);
      // The personal settings list the allowed hosts and the scope cap from their own query.
      queryClient.invalidateQueries({ queryKey: mcpConnectionKeys.all, exact: true });
      // Both lists mark the clients the policy stops.
      queryClient.invalidateQueries({ queryKey: adminAiIntegrationKeys.clients });
      queryClient.invalidateQueries({ queryKey: oauthSessionKeys.all });
    },
  });
}

export function useAdminAiIntegrationClients() {
  return useQuery({
    queryKey: adminAiIntegrationKeys.clients,
    queryFn: async () => readOk<ListAiIntegrationClientsResponse>(await routes().clients.$get()),
  });
}

/** A client write. The list is reloaded after a success and after a 409, which means what it shows is out of date. */
function useClientMutation<TInput, TResult>(mutationFn: (input: TInput) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation<TResult, Error, TInput>({
    mutationFn,
    onSettled: (_data, error) => {
      if (error && !(error instanceof AiIntegrationRequestError && error.status === 409)) return;
      // The administrator's own connections through this client are listed in the personal settings.
      queryClient.invalidateQueries({ queryKey: oauthSessionKeys.all });
      return queryClient.invalidateQueries({ queryKey: adminAiIntegrationKeys.clients });
    },
  });
}

export function useRevokeAdminAiIntegrationClient() {
  return useClientMutation(async (clientId: string) => readOk<AiIntegrationClientStatusResponse>(await routes().clients.revoke.$post({ json: { clientId } })));
}

export function useAdminAiIntegrationConnections(clientId: string) {
  return useQuery({
    queryKey: adminAiIntegrationKeys.connections(clientId),
    queryFn: async () => readOk<ListAiIntegrationConnectionsResponse>(await routes().connections.$get({ query: { clientId } })),
  });
}
