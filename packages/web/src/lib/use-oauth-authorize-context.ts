'use client';

import { useQuery } from '@tanstack/react-query';
import type { AuthorizeContextRequest, AuthorizeContextResponse } from '@crowi/api-contract';
import { apiClient } from './api-client';

/** The context routes bind to the browser with a cookie, which a split-origin deployment only sends when asked to. */
export const OAUTH_AUTHORIZE_INIT = { init: { credentials: 'include' as const } };

/** How the server answered an authorization request, one variant per screen. */
export type AuthorizeContextOutcome =
  | { kind: 'ok'; context: AuthorizeContextResponse }
  | { kind: 'pending' }
  | { kind: 'unusable' }
  | { kind: 'unavailable' }
  | { kind: 'invalid' }
  | { kind: 'failed' };

export const oauthAuthorizeContextKeys = {
  all: ['oauth', 'authorize-context'] as const,
  detail: (request: AuthorizeContextRequest | null) => [...oauthAuthorizeContextKeys.all, request] as const,
};

async function createAuthorizeContext(request: AuthorizeContextRequest): Promise<AuthorizeContextOutcome> {
  try {
    const response = await apiClient.oauth.authorize.context.$post({ json: request }, OAUTH_AUTHORIZE_INIT);
    if (response.status === 200) return { kind: 'ok', context: await response.json() };
    if (response.status === 503) return { kind: 'unavailable' };
    if (response.status === 400) {
      const { error } = await response.json();
      if (error === 'unauthorized_client') return { kind: 'pending' };
      if (error === 'invalid_client') return { kind: 'unusable' };
      return { kind: 'invalid' };
    }
    return { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * Ask the server to validate the authorization request once. Every answer is
 * data, never a thrown error, and is never refetched by itself: each call
 * creates a context (and may record an external client as pending).
 * `refetch` is how a spent context is replaced.
 */
export function useOAuthAuthorizeContext(request: AuthorizeContextRequest | null) {
  return useQuery({
    queryKey: oauthAuthorizeContextKeys.detail(request),
    queryFn: () => createAuthorizeContext(request as AuthorizeContextRequest),
    enabled: request !== null,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
