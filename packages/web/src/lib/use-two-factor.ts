'use client';

import type {
  TwoFactorBackupCodesResponse,
  TwoFactorDisableRequest,
  TwoFactorFactorRequest,
  TwoFactorSetupResponse,
  TwoFactorStatusResponse,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from './api-client';
import { storeTokens } from './auth-token';
import { errorMessage } from './error-message';
import { passkeyKeys } from './passkey-keys';
import { twoFactorKeys } from './two-factor-keys';
import { encodeProviderOrThrow } from './use-auth-providers';

/** A localized `message`, plus the wire `code` when the server answered. */
export type TwoFactorError = Error & { code?: string };

async function toError(response: { json: () => Promise<unknown> }): Promise<TwoFactorError> {
  const body = (await response.json().catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined;
  const error: TwoFactorError = new Error(errorMessage(body?.error?.code, body?.error?.message));
  error.code = body?.error?.code;
  return error;
}

interface TwoFactorStatusOptions {
  enabled?: boolean;
  staleTime?: number;
  refetchOnWindowFocus?: 'always';
}

export function useTwoFactorStatus(options: TwoFactorStatusOptions = {}) {
  return useQuery({
    ...options,
    queryKey: twoFactorKeys.status(),
    queryFn: async (): Promise<TwoFactorStatusResponse> => {
      const response = await apiClient.me['two-factor'].$get();
      if (response.status !== 200) throw await toError(response);
      return response.json();
    },
  });
}

/**
 * The status as read since the caller appeared: what a screen needs before it offers setup, which also depends on the
 * cookie that reading sends. `ready` stays true through later reads, so what is on screen is not taken away.
 */
export function useFreshTwoFactorStatus(options: Pick<TwoFactorStatusOptions, 'enabled' | 'refetchOnWindowFocus'> = {}) {
  const query = useTwoFactorStatus({ ...options, staleTime: 0 });
  const { refetch, isFetchedAfterMount, isError, isFetching, data } = query;
  const active = options.enabled !== false;
  useEffect(() => {
    if (active) void refetch();
  }, [active, refetch]);

  const [ready, setReady] = useState(false);
  if (!ready && isFetchedAfterMount && !isError && !isFetching && data) setReady(true);

  return { status: data, ready, failed: !ready && isFetchedAfterMount && isError && !isFetching, refetch };
}

/** Reads again when another tab replaces the access token. */
export function useRefetchOnTokenChange(refetch: () => unknown) {
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'accessToken') void refetch();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [refetch]);
}

/**
 * Sends one request that carries a password, a code or a secret. Deliberately not
 * a React Query mutation: the MutationCache would keep the input and the
 * response, and would replay a request paused while offline.
 *
 * `run` resolves to the response, or `undefined` when it failed (see `error`) or
 * was cancelled. A response arriving after `cancel` is dropped, tokens included.
 */
function useTwoFactorAction<Input, Output>(send: (input: Input, signal: AbortSignal) => Promise<Output>, onSuccess: (output: Output) => void) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<TwoFactorError | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const reset = useCallback(() => setError(null), []);

  const run = async (input: Input): Promise<Output | undefined> => {
    cancel();
    const controller = new AbortController();
    controllerRef.current = controller;
    setPending(true);
    setError(null);
    try {
      const output = await send(input, controller.signal);
      if (controller.signal.aborted) return undefined;
      onSuccess(output);
      setPending(false);
      return output;
    } catch (e) {
      if (controller.signal.aborted) return undefined;
      // Without a `code` it never reached an answer: the transport's own message is not for the user.
      setError(e instanceof Error && 'code' in e ? (e as TwoFactorError) : new Error(m['auth.common.server_error']()));
      setPending(false);
      return undefined;
    }
  };

  return { pending, error, run, cancel, reset };
}

function useInvalidateStatus() {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: twoFactorKeys.status() });
    queryClient.invalidateQueries({ queryKey: passkeyKeys.statuses() });
  };
}

export function useStartTwoFactorSetup() {
  return useTwoFactorAction(
    async (input: { password: string }, signal): Promise<TwoFactorSetupResponse> => {
      const response = await apiClient.me['two-factor'].setup.$post({ json: input }, { init: { signal } });
      if (response.status !== 200) throw await toError(response);
      return response.json();
    },
    () => {},
  );
}

/** Enabling and regenerating revoke the current token; the response carries the replacement. */
function useBackupCodesAction<Input>(send: (input: Input, signal: AbortSignal) => Promise<TwoFactorBackupCodesResponse>) {
  const invalidate = useInvalidateStatus();
  return useTwoFactorAction(send, (body) => {
    storeTokens(body, body.expiresIn);
    invalidate();
  });
}

export function useConfirmTwoFactorSetup() {
  return useBackupCodesAction(async (input: { code: string }, signal) => {
    const response = await apiClient.me['two-factor'].setup.confirm.$post({ json: input }, { init: { signal } });
    if (response.status !== 200) throw await toError(response);
    return response.json();
  });
}

export function useRegenerateBackupCodes() {
  return useBackupCodesAction(async (input: TwoFactorFactorRequest, signal) => {
    const response = await apiClient.me['two-factor']['backup-codes'].regenerate.$post({ json: input }, { init: { signal } });
    if (response.status !== 200) throw await toError(response);
    return response.json();
  });
}

/** Starting a provider link on an account with two-factor on; `run` resolves to the URL to leave for. */
export function useConfirmProviderLink(provider: string, continuePath?: string) {
  return useTwoFactorAction(
    async (factor: TwoFactorFactorRequest, signal): Promise<{ authorizationUrl: string }> => {
      const response = await apiClient.auth.providers[':name']['link-start'].$post(
        { param: { name: encodeProviderOrThrow(provider) }, json: { factor, ...(continuePath && { continuePath }) } },
        { init: { signal, credentials: 'include' } },
      );
      if (response.status !== 200) throw await toError(response);
      return response.json();
    },
    () => {},
  );
}

export function useAcknowledgeBackupCodes() {
  const invalidate = useInvalidateStatus();
  return useTwoFactorAction(async (input: { backupCodesGeneratedAt: string }, signal) => {
    const response = await apiClient.me['two-factor']['backup-codes'].acknowledge.$post({ json: input }, { init: { signal } });
    if (response.status !== 200) throw await toError(response);
    return response.json();
  }, invalidate);
}

export function useDisableTwoFactor() {
  const invalidate = useInvalidateStatus();
  return useTwoFactorAction(async (input: TwoFactorDisableRequest, signal) => {
    const response = await apiClient.me['two-factor'].$delete({ json: input }, { init: { signal } });
    if (response.status !== 200) {
      const error = await toError(response);
      // The screen is older than the requirement: read the status again.
      if (error.code === 'TWO_FACTOR_REQUIRED') invalidate();
      throw error;
    }
    return response.json();
  }, invalidate);
}
