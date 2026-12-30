'use client';

import type { Theme, UpdatePasswordRequest, UpdateProfileRequest } from '@crowi/api-contract';
import { getLocale, type Locale, locales, setLocale } from '@paraglide/runtime.js';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from './api-client';
import { storeTokens } from './auth-token';
import { passkeyKeys } from './passkey-keys';
import { twoFactorKeys } from './two-factor-keys';

function profileLangToLocale(lang: string | undefined | null): Locale | null {
  if (!lang) return null;
  const lower = lang.toLowerCase().replace('_', '-');
  if (locales.includes(lower as Locale)) return lower as Locale;
  const base = lower.split('-')[0];
  return locales.includes(base as Locale) ? (base as Locale) : null;
}

/**
 * The viewer's own name and picture are embedded in most responses (the
 * signed-in user, pages, comments, member lists, ...), so a change to them
 * makes the whole cache stale. Only the queries on screen refetch now.
 */
function invalidateOwnIdentity(queryClient: QueryClient): void {
  queryClient.invalidateQueries();
}

/**
 * RFC-0006 Phase 4 Batch 2 — switched all `me` hooks from
 * `apiClient.me.*` (ts-rest) to `apiClient.me.*.$method` (`createClient`).
 * Wire payload is unchanged; the only difference at the call site is
 * `response.ok` / `response.json()` instead of ts-rest's `result.status` +
 * `result.body`. The `unwrapResult` helper isn't reused here because the
 * legacy error envelopes (`{ status: 'error', errors: string[] }`) need
 * resource-specific handling, just as before.
 */
export function useProfile() {
  return useQuery({
    queryKey: ['profile'],
    queryFn: async () => {
      const response = await apiClient.me.$get();
      if (!response.ok) {
        throw new Error('Failed to fetch profile');
      }
      return response.json();
    },
  });
}

export function useUpdateProfile() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: UpdateProfileRequest) => {
      const response = await apiClient.me.$put({ json: data });
      if (response.status === 200) {
        return response.json();
      }
      // 400 surfaces a `{ status: 'error', code?, errors: string[], message? }`
      // body; carry the `code` on the thrown error so the form can show a
      // localized message (the server `message` is English).
      if (response.status === 400) {
        const body = (await response.json()) as { code?: string; errors?: string[]; message?: string };
        const err = new Error(body.errors?.[0] || body.message || 'Failed to update profile') as Error & { code?: string };
        err.code = body.code;
        throw err;
      }
      throw new Error('Failed to update profile');
    },
    onSuccess: (_, variables) => {
      invalidateOwnIdentity(queryClient);
      const target = profileLangToLocale(variables.userForm?.lang);
      if (target && target !== getLocale()) {
        // Reloads the page so Server Components re-render in the new locale.
        setLocale(target);
      }
    },
  });
}

/**
 * Persist the preferred theme to `User.theme` so it syncs across devices.
 * Driven by `ThemeSync` (which observes the `next-themes` value), not by the
 * profile form. On success we patch the cached profile in place rather than
 * invalidating — the value we just wrote is authoritative and a refetch would
 * race the optimistic UI the toggle already applied.
 */
export function useUpdateTheme() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (theme: Theme) => {
      const response = await apiClient.me.theme.$patch({ json: { theme } });
      if (response.status === 200) {
        return response.json();
      }
      throw new Error('Failed to update theme');
    },
    onSuccess: (data) => {
      queryClient.setQueryData(['profile'], (prev) => (prev ? { ...prev, theme: data.theme } : prev));
    },
  });
}

export function useUploadPicture() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (file: File) => {
      // `apiClient`'s `$post` for multipart/form-data takes the field
      // map as `form` (mirrors Hono's `c.req.parseBody()` field shape).
      const response = await apiClient.me.picture.$post({
        form: { file },
      });
      if (response.status === 200) {
        return response.json();
      }
      if (response.status === 400) {
        const body = (await response.json()) as { errors?: string[]; message?: string };
        throw new Error(body.errors?.[0] || body.message || 'Failed to upload picture');
      }
      throw new Error('Failed to upload picture');
    },
    onSuccess: () => {
      invalidateOwnIdentity(queryClient);
    },
  });
}

export function useDeletePicture() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      const response = await apiClient.me.picture.$delete();
      if (response.status === 200) {
        return response.json();
      }
      if (response.status === 400) {
        const body = (await response.json()) as { errors?: string[]; message?: string };
        throw new Error(body.errors?.[0] || body.message || 'Failed to delete picture');
      }
      throw new Error('Failed to delete picture');
    },
    onSuccess: () => {
      invalidateOwnIdentity(queryClient);
    },
  });
}

export function useUpdatePassword() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: UpdatePasswordRequest) => {
      const response = await apiClient.me.password.$put({ json: data });
      if (response.status === 200) {
        const body = await response.json();
        // Changing the password revokes every token minted before it,
        // this tab's included. The response carries a replacement pair —
        // store it right away or the next request 401s and the user is
        // bounced to the login screen for changing their own password.
        storeTokens(body, body.expiresIn);
        return body;
      }
      // 400 surfaces a structured `{ errors: string[], message? }` shape
      // so we can join multiple validation messages.
      if (response.status === 400) {
        const body = (await response.json()) as { errors?: string[]; message?: string };
        const errors = body.errors || [];
        throw new Error(errors.length > 0 ? errors.join(', ') : body.message || 'Failed to update password');
      }
      throw new Error('Failed to update password');
    },
    // Whether the account has a password decides what the two-factor card offers.
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: twoFactorKeys.status() });
      queryClient.invalidateQueries({ queryKey: passkeyKeys.statuses() });
    },
  });
}
