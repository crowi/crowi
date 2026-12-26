import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock `apiClient` so the mutation hits our fake instead of the network
// (matches use-admin-mail-settings.test.ts's pattern).
const { securityGet, securityPut } = vi.hoisted(() => ({
  securityGet: vi.fn(),
  securityPut: vi.fn(),
}));
vi.mock('./api-client', () => ({
  apiClient: { admin: { security: { $get: securityGet, $put: securityPut } } },
}));

import * as m from '@paraglide/messages.js';
import { appInfoKeys } from './use-app-info';
import { adminAppSettingsKeys } from './use-admin-app-settings';
import { useUpdateAdminSecuritySettings } from './use-admin-security';

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

function wrapperFor(client: QueryClient) {
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return wrapper;
}

beforeEach(() => {
  securityGet.mockReset();
  securityPut.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useUpdateAdminSecuritySettings — invalidation (feature-admin-app-registration-mode AC-11)', () => {
  it('invalidates the app settings query after a successful security update', async () => {
    const updated = { registrationMode: 'Closed' as const, registrationWhiteList: [], linkCardEnabled: true, htmlSanitizationEnabled: true };
    securityPut.mockResolvedValue({ status: 200, json: async () => updated });

    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateAdminSecuritySettings(), { wrapper: wrapperFor(client) });

    await act(async () => {
      await result.current.mutateAsync(updated);
    });

    const keys = invalidateSpy.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toContainEqual(adminAppSettingsKeys.settings);
    expect(keys).toContainEqual(appInfoKeys.all);
  });
});

describe('useUpdateAdminSecuritySettings — partial body (html-policy-mutation)', () => {
  it('forwards a partial request without filling in absent fields, and caches the full response', async () => {
    const full = { registrationMode: 'Closed' as const, registrationWhiteList: ['a.example'], linkCardEnabled: false, htmlSanitizationEnabled: false };
    securityPut.mockResolvedValue({ status: 200, json: async () => full });

    const client = makeClient();
    const { result } = renderHook(() => useUpdateAdminSecuritySettings(), { wrapper: wrapperFor(client) });

    await act(async () => {
      await result.current.mutateAsync({ htmlSanitizationEnabled: false });
    });

    expect(securityPut).toHaveBeenCalledWith({ json: { htmlSanitizationEnabled: false } });
    expect(client.getQueryData(['admin', 'security'])).toEqual(full);
  });
});

describe('useUpdateAdminSecuritySettings — a refused proxy entry', () => {
  const refusedWith = async (error: unknown) => {
    securityPut.mockResolvedValue({ status: 400, json: async () => ({ error }) });
    const { result } = renderHook(() => useUpdateAdminSecuritySettings(), { wrapper: wrapperFor(makeClient()) });
    return result.current.mutateAsync({ trustedProxyCidrs: ['nope'] }).catch((err: Error) => err.message);
  };

  it('names the entries in the language of the screen', async () => {
    const message = await refusedWith({
      code: 'VALIDATION_ERROR',
      message: 'server text',
      details: { fieldErrors: { trustedProxyCidrs: ['nope', '10.0.0.1/99'] }, formErrors: [] },
    });
    expect(message).toBe(m['admin.security.invalid_trusted_proxy_cidrs']({ entries: 'nope, 10.0.0.1/99' }));
  });

  it('falls back to the general message for any other refusal', async () => {
    expect(await refusedWith({ code: 'VALIDATION_ERROR', message: 'server text' })).toBe(m['admin.security.failed_to_save']());
  });
});

describe('useUpdateAdminSecuritySettings — external-only registration with no usable provider', () => {
  it('says why in the language of the screen', async () => {
    securityPut.mockResolvedValue({ status: 409, json: async () => ({ error: { code: 'NO_USABLE_PROVIDER', message: 'server text' } }) });
    const { result } = renderHook(() => useUpdateAdminSecuritySettings(), { wrapper: wrapperFor(makeClient()) });

    const message = await result.current.mutateAsync({ registrationMethods: 'external-only' }).catch((err: Error) => err.message);

    expect(message).toBe(m['errors.no_usable_provider']());
  });
});
