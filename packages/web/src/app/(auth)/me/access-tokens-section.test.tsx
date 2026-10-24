import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { useAccessTokens, useCreateAccessToken, useDeleteAccessToken, mutateAsync } = vi.hoisted(() => ({
  useAccessTokens: vi.fn(),
  useCreateAccessToken: vi.fn(),
  useDeleteAccessToken: vi.fn(),
  mutateAsync: vi.fn(),
}));

vi.mock('@/lib/use-access-tokens', () => ({ useAccessTokens, useCreateAccessToken, useDeleteAccessToken }));

import { AccessTokensSection } from './access-tokens-section';

beforeEach(() => {
  vi.clearAllMocks();
  useAccessTokens.mockReturnValue({ data: { accessTokens: [] }, isLoading: false, error: null });
  useCreateAccessToken.mockReturnValue({ mutateAsync, isPending: false });
  useDeleteAccessToken.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  mutateAsync.mockResolvedValue({ token: 'crowi_pat_x' });
});

afterEach(cleanup);

const checkbox = (scope: string) => screen.getByText(scope).closest('label')?.querySelector('input') as HTMLInputElement;

describe('AccessTokensSection scope selection', () => {
  const openDialog = () => {
    render(<AccessTokensSection />);
    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.includes('新しいトークン')) as HTMLElement);
  };

  it('keeps explicit permission scopes out of the default selection but lets them be chosen', () => {
    openDialog();
    expect(checkbox('pages:read')).toBeChecked();
    for (const scope of ['page-access:propose', 'roles:read', 'roles:propose']) {
      expect(checkbox(scope)).not.toBeChecked();
    }
    fireEvent.click(checkbox('roles:read'));
    expect(checkbox('roles:read')).toBeChecked();
  });
});
