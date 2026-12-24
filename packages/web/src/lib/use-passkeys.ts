'use client';

import type {
  PasskeyMutationResponse,
  PasskeyRegistrationAuthorizeRequest,
  PasskeyRegistrationAuthorizeResponse,
  PasskeyRegistrationFinishRequest,
  PasskeyRegistrationStartResponse,
  PasskeyStatus,
  PasskeySummary,
} from '@crowi/api-contract';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { apiClient, apiFetchForPasskeys } from './api-client';
import { getAccessToken, storeTokens } from './auth-token';
import { readUserId } from './editor-reauth-account';
import { API_TIMEOUT_MS, TIMEOUT_ABORT_REASON } from './fetch-timeout';
import { type PasskeyAttempt, type PasskeyFailure, passkeyError, readHttpFailure, supportsPasskeys } from './passkey-browser';
import { authKeys } from './use-auth';

export const passkeyKeys = {
  all: ['passkeys'] as const,
  capability: () => ['passkeys', 'capability'] as const,
  statuses: () => ['passkeys', 'status'] as const,
  status: (ownerId: string) => ['passkeys', 'status', ownerId] as const,
};

/**
 * Whether this wiki, at this address, can use passkeys. A failed read is an
 * answer (`null`), never an error: nothing here may raise the global
 * connection dialog.
 */
export function usePasskeyCapability() {
  const query = useQuery({
    queryKey: passkeyKeys.capability(),
    queryFn: async () => {
      try {
        const response = await apiClient.auth.passkeys.capability.$get();
        return response.status === 200 ? await response.json() : null;
      } catch {
        return null;
      }
    },
    staleTime: 60_000,
    retry: false,
  });
  const capability = query.data ?? null;
  const serverAvailable = capability?.available === true && typeof window !== 'undefined' && capability.origin === window.location.origin;
  return { capability, isPending: query.isPending, serverAvailable, usable: serverAvailable && supportsPasskeys() };
}

/** Only `code`, never a numeric status: the global handler must not read a 503 as a server outage. */
export type PasskeyQueryError = Error & { code?: string };

export function usePasskeyStatus(ownerId: string) {
  const { capability, serverAvailable } = usePasskeyCapability();
  // A wiki that turned local sign-in off still lists the keys it holds.
  const readable = serverAvailable || (capability?.available === false && capability.reason === 'LOCAL_SIGN_IN_DISABLED');
  return useQuery({
    queryKey: passkeyKeys.status(ownerId),
    enabled: readable,
    retry: false,
    // After an unknown result only the user may ask for the list again.
    refetchOnReconnect: false,
    queryFn: async ({ signal }): Promise<PasskeyStatus> => {
      const response = await apiClient.me.passkeys.$get(
        {},
        {
          init: { signal },
          fetch: apiFetchForPasskeys(ownerId, () => true),
        },
      );
      if (response.status === 200) return response.json();
      const failure = await readHttpFailure(response);
      const error: PasskeyQueryError = new Error('Failed to load passkeys');
      error.code = failure.code;
      throw error;
    },
  });
}

/** Whether the notices about keys that stay working have anything to talk about. */
export function useHasPasskeys(ownerId: string): boolean {
  const { serverAvailable } = usePasskeyCapability();
  const { data } = usePasskeyStatus(ownerId);
  return serverAvailable && (data?.passkeys.length ?? 0) > 0;
}

export type PasskeyActionResult<T> = { ok: true; data: T } | { ok: false; failure: PasskeyFailure };

/**
 * Runs a write under its own timer. The fetch timer stops at the response
 * headers, so a body that never arrives would otherwise hold the dialog shut.
 * Neither closing the dialog nor leaving the page ends it: the server may
 * already have moved the session on.
 */
async function withLockTimeout<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(TIMEOUT_ABORT_REASON), API_TIMEOUT_MS);
  const timedOut = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError'))));
  try {
    return await Promise.race([send(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** A write whose outcome is being waited for does not follow the dialog's attempt. */
const NEVER_STOPPED: PasskeyAttempt = { signal: new AbortController().signal, isActive: () => true, isExpired: () => false, setDeadline: () => {} };

async function attemptResult<T>(attempt: PasskeyAttempt, run: () => Promise<PasskeyActionResult<T>>): Promise<PasskeyActionResult<T>> {
  try {
    return await run();
  } catch (error) {
    return { ok: false, failure: passkeyError(error, attempt) };
  }
}

async function refused(response: Parameters<typeof readHttpFailure>[0], attempt: PasskeyAttempt) {
  return { ok: false as const, failure: passkeyError(await readHttpFailure(response), attempt) };
}

export function usePasskeyActions(ownerId: string) {
  const queryClient = useQueryClient();

  return useMemo(() => {
    const transport = (attempt: PasskeyAttempt) => ({ init: { signal: attempt.signal }, fetch: apiFetchForPasskeys(ownerId, attempt.isActive) });
    /** For a write that is waited out: only its own timer ends it. */
    const lockedTransport = (signal: AbortSignal) => ({ init: { signal }, fetch: apiFetchForPasskeys(ownerId, () => true) });

    /**
     * Keeps the new token pair only while the session is still this account's,
     * then shows the new list to whoever is still looking.
     */
    const applyMutation = (body: PasskeyMutationResponse, attempt: PasskeyAttempt) => {
      const claimed = [body.user.id, readUserId(body.accessToken), readUserId(body.refreshToken)];
      if (claimed.every((userId) => userId === ownerId) && readUserId(getAccessToken()) === ownerId) storeTokens(body, body.expiresIn);
      if (!attempt.isActive()) return;
      queryClient.setQueryData<PasskeyStatus>(passkeyKeys.status(ownerId), (previous) => previous && { ...previous, passkeys: body.passkeys });
      void queryClient.invalidateQueries({ queryKey: authKeys.all });
      void queryClient.invalidateQueries({ queryKey: ['profile'] });
    };

    return {
      start: (input: Record<string, never>, attempt: PasskeyAttempt) =>
        attemptResult<PasskeyRegistrationStartResponse>(attempt, async () => {
          const response = await apiClient.me.passkeys.registration.start.$post({ json: input }, transport(attempt));
          if (response.status !== 200) return refused(response, attempt);
          return { ok: true, data: await response.json() };
        }),

      authorize: (input: PasskeyRegistrationAuthorizeRequest, attempt: PasskeyAttempt) =>
        attemptResult<PasskeyRegistrationAuthorizeResponse>(attempt, async () => {
          const response = await apiClient.me.passkeys.registration.authorize.$post({ json: input }, transport(attempt));
          if (response.status !== 200) return refused(response, attempt);
          return { ok: true, data: await response.json() };
        }),

      finish: (input: PasskeyRegistrationFinishRequest, attempt: PasskeyAttempt) =>
        attemptResult<PasskeyMutationResponse>(NEVER_STOPPED, () =>
          withLockTimeout(async (signal): Promise<PasskeyActionResult<PasskeyMutationResponse>> => {
            const response = await apiClient.me.passkeys.registration.finish.$post({ json: input }, lockedTransport(signal));
            if (response.status !== 200) return refused(response, NEVER_STOPPED);
            const body = await response.json();
            applyMutation(body, attempt);
            return { ok: true, data: body };
          }),
        ),

      cancel: (input: { intentToken: string }, attempt: PasskeyAttempt) =>
        attemptResult<void>(attempt, async () => {
          const response = await apiClient.me.passkeys.registration.cancel.$post({ json: input }, transport(attempt));
          if (response.status !== 204) return refused(response, attempt);
          return { ok: true, data: undefined };
        }),

      rename: ({ id, name }: { id: string; name: string }, attempt: PasskeyAttempt) =>
        attemptResult<PasskeySummary>(NEVER_STOPPED, () =>
          withLockTimeout(async (signal): Promise<PasskeyActionResult<PasskeySummary>> => {
            const response = await apiClient.me.passkeys[':id'].$patch({ param: { id }, json: { name } }, lockedTransport(signal));
            if (response.status !== 200) return refused(response, NEVER_STOPPED);
            const renamed = await response.json();
            if (attempt.isActive()) {
              queryClient.setQueryData<PasskeyStatus>(passkeyKeys.status(ownerId), (previous) =>
                previous ? { ...previous, passkeys: previous.passkeys.map((item) => (item.id === renamed.id ? renamed : item)) } : previous,
              );
            }
            return { ok: true, data: renamed };
          }),
        ),

      remove: ({ id }: { id: string }, attempt: PasskeyAttempt) =>
        attemptResult<PasskeyMutationResponse>(NEVER_STOPPED, () =>
          withLockTimeout(async (signal): Promise<PasskeyActionResult<PasskeyMutationResponse>> => {
            const response = await apiClient.me.passkeys[':id'].$delete({ param: { id } }, lockedTransport(signal));
            if (response.status !== 200) return refused(response, NEVER_STOPPED);
            const body = await response.json();
            applyMutation(body, attempt);
            return { ok: true, data: body };
          }),
        ),

      reload: () => queryClient.refetchQueries({ queryKey: passkeyKeys.status(ownerId) }),
    };
  }, [ownerId, queryClient]);
}

/** After an unknown result the user may have to sign in again; the URL brings them back to this tab. */
export function keepSecurityTab(): void {
  const url = new URL(window.location.href);
  url.searchParams.set('tab', 'security');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}
