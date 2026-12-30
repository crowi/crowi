import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { authMeGet, picturePost, pictureDelete, mePut } = vi.hoisted(() => ({
  authMeGet: vi.fn(),
  picturePost: vi.fn(),
  pictureDelete: vi.fn(),
  mePut: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('./api-client', () => ({
  apiClient: {
    auth: { me: { $get: authMeGet } },
    me: { $put: mePut, picture: { $post: picturePost, $delete: pictureDelete } },
  },
}));

import { storeTokens } from './auth-token';
import { pageKeys, userPageKeys } from './page-query-keys';
import { makeApiResponse } from './test-utils/mocks';
import { useAuth } from './use-auth';
import { useDeletePicture, useUpdateProfile, useUploadPicture } from './use-profile';

const OLD = '/api/attachments/by-key/user%2Fu1.png?v=1';
const NEW = '/api/attachments/by-key/user%2Fu1.png?v=2';
const me = (over: { name?: string; image?: string }) =>
  makeApiResponse(200, { user: { id: 'u1', username: 'alice', name: 'Alice', status: 2, createdAt: '2024-01-01T00:00:00Z', ...over } });

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook(() => ({ auth: useAuth(), upload: useUploadPicture(), remove: useDeletePicture(), update: useUpdateProfile() }), { wrapper });
  return { client, view };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  storeTokens({ accessToken: 'access', refreshToken: 'refresh' });
});

describe('own profile changes reach the signed-in user shown across the app', () => {
  it('shows the new picture after an upload, and re-reads other views that carry it', async () => {
    authMeGet.mockResolvedValueOnce(me({ image: OLD })).mockResolvedValue(me({ image: NEW }));
    picturePost.mockResolvedValue(makeApiResponse(200, { status: true, url: NEW, message: '' }));
    const { client, view } = setup();
    client.setQueryData(userPageKeys.profile('alice'), { user: { image: OLD } });
    client.setQueryData(pageKeys.detail({ path: '/a' }), { page: null });
    await waitFor(() => expect(view.result.current.auth.user?.image).toBe(OLD));

    await act(() => view.result.current.upload.mutateAsync(new File(['x'], 'avatar.png', { type: 'image/png' })));

    await waitFor(() => expect(view.result.current.auth.user?.image).toBe(NEW));
    expect(client.getQueryState(userPageKeys.profile('alice'))?.isInvalidated).toBe(true);
    expect(client.getQueryState(pageKeys.detail({ path: '/a' }))?.isInvalidated).toBe(true);
  });

  it('drops the picture after it is deleted', async () => {
    authMeGet.mockResolvedValueOnce(me({ image: OLD })).mockResolvedValue(me({}));
    pictureDelete.mockResolvedValue(makeApiResponse(200, { status: 'ok', message: '' }));
    const { view } = setup();
    await waitFor(() => expect(view.result.current.auth.user?.image).toBe(OLD));

    await act(() => view.result.current.remove.mutateAsync());

    await waitFor(() => expect(view.result.current.auth.user?.image).toBeUndefined());
  });

  it('shows the new name after the profile is saved', async () => {
    authMeGet.mockResolvedValueOnce(me({})).mockResolvedValue(me({ name: 'Alice B' }));
    mePut.mockResolvedValue(makeApiResponse(200, {}));
    const { view } = setup();
    await waitFor(() => expect(view.result.current.auth.user?.name).toBe('Alice'));

    await act(() => view.result.current.update.mutateAsync({ userForm: { name: 'Alice B', email: 'a@example.com', lang: 'en' } }));

    await waitFor(() => expect(view.result.current.auth.user?.name).toBe('Alice B'));
  });
});
