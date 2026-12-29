import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { settingsPut, revokePost, connectionGet, sessionsGet } = vi.hoisted(() => ({
  settingsPut: vi.fn(),
  revokePost: vi.fn(),
  connectionGet: vi.fn(),
  sessionsGet: vi.fn(),
}));
vi.mock('./api-client', () => ({
  apiClient: {
    admin: { 'ai-integrations': { $put: settingsPut, clients: { revoke: { $post: revokePost } } } },
    me: { 'mcp-connection': { $get: connectionGet }, 'oauth-sessions': { $get: sessionsGet } },
  },
}));

import { makeApiResponse } from './test-utils/mocks';
import { useRevokeAdminAiIntegrationClient, useUpdateAdminAiIntegrationPolicy } from './use-admin-ai-integrations';
import { useMcpConnection } from './use-mcp-connection';
import { useOAuthSessions } from './use-oauth-sessions';

// The app's own staleTime: with it, a remounted screen shows the cached answer unless a write marked it out of date.
const makeWrapper = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  return ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
};

beforeEach(() => {
  for (const mock of [settingsPut, revokePost, connectionGet, sessionsGet]) mock.mockReset();
});
afterEach(cleanup);

describe('admin AI integration writes reach the personal settings screen without a reload', () => {
  it('shows a newly allowed service host when the personal settings are opened again', async () => {
    const wrapper = makeWrapper();
    connectionGet.mockResolvedValueOnce(makeApiResponse(200, { externalHosts: ['claude.ai'] }));
    const before = renderHook(() => useMcpConnection(), { wrapper });
    await waitFor(() => expect(before.result.current.data).toEqual({ externalHosts: ['claude.ai'] }));
    before.unmount();

    settingsPut.mockResolvedValue(makeApiResponse(200, {}));
    const admin = renderHook(() => useUpdateAdminAiIntegrationPolicy(), { wrapper });
    await act(async () => {
      await admin.result.current.mutateAsync({} as never);
    });

    connectionGet.mockResolvedValue(makeApiResponse(200, { externalHosts: ['claude.ai', 'chatgpt.com'] }));
    const after = renderHook(() => useMcpConnection(), { wrapper });
    await waitFor(() => expect(after.result.current.data).toEqual({ externalHosts: ['claude.ai', 'chatgpt.com'] }));
  });

  it('marks the connection of a revoked client when the personal settings are opened again', async () => {
    const wrapper = makeWrapper();
    sessionsGet.mockResolvedValueOnce(makeApiResponse(200, { oauthSessions: [{ id: 's1', clientStatus: 'active' }] }));
    const before = renderHook(() => useOAuthSessions(), { wrapper });
    await waitFor(() => expect(before.result.current.data).toEqual({ oauthSessions: [{ id: 's1', clientStatus: 'active' }] }));
    before.unmount();

    revokePost.mockResolvedValue(makeApiResponse(200, {}));
    const admin = renderHook(() => useRevokeAdminAiIntegrationClient(), { wrapper });
    await act(async () => {
      await admin.result.current.mutateAsync('https://chatgpt.com/client.json');
    });

    sessionsGet.mockResolvedValue(makeApiResponse(200, { oauthSessions: [{ id: 's1', clientStatus: 'revoked' }] }));
    const after = renderHook(() => useOAuthSessions(), { wrapper });
    await waitFor(() => expect(after.result.current.data).toEqual({ oauthSessions: [{ id: 's1', clientStatus: 'revoked' }] }));
  });
});
