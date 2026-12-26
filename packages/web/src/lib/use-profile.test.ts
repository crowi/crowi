import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook } from '@testing-library/react';
import { act, createElement, type PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const put = vi.hoisted(() => vi.fn());
vi.mock('./api-client', () => ({ apiClient: { me: { password: { $put: put } } } }));
vi.mock('./auth-token', () => ({ storeTokens: vi.fn() }));

import { makeApiResponse } from './test-utils/mocks';
import { twoFactorKeys } from './two-factor-keys';
import { useUpdatePassword } from './use-profile';

afterEach(cleanup);

describe('useUpdatePassword', () => {
  it('refreshes the two-factor status, which depends on whether there is a password', async () => {
    put.mockResolvedValue(makeApiResponse(200, { expiresIn: 60 }));
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useUpdatePassword(), {
      wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    });

    await act(() => result.current.mutateAsync({ newPassword: 'n', newPasswordConfirm: 'n' }));

    expect(invalidate).toHaveBeenCalledWith({ queryKey: twoFactorKeys.status() });
  });
});
