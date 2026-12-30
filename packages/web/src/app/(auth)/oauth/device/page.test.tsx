import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse, nextNavigationMockModule } from '@/lib/test-utils/mocks';

const { searchParamsGet, deviceGet, verifyPost } = vi.hoisted(() => ({ searchParamsGet: vi.fn(), deviceGet: vi.fn(), verifyPost: vi.fn() }));

vi.mock('next/navigation', () => nextNavigationMockModule({ push: vi.fn(), searchParamsGet }));
vi.mock('@/lib/api-client', () => ({ apiClient: { oauth: { device: { $get: deviceGet, verify: { $post: verifyPost } } } } }));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { name: 'Alice Example', username: 'alice' } }) }));

import OAuthDevicePage from './page';

const openConsent = async (userCode: string) => {
  searchParamsGet.mockImplementation((key: string) => (key === 'user_code' ? userCode : null));
  deviceGet.mockResolvedValue(makeApiResponse(200, { client_id: 'crowi-cli', scopes: ['pages:read'] }));
  render(<OAuthDevicePage />);
  fireEvent.click(screen.getByRole('button', { name: '続ける' }));
  await screen.findByRole('button', { name: '許可する' });
};

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('OAuth device page — consent step', () => {
  it('shows the code, the signed-in account and when to cancel', async () => {
    await openConsent('BCDF-1234');

    expect(screen.getByText('BCDF-1234')).toBeInTheDocument();
    expect(screen.getByText('Alice Example (@alice)')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('キャンセルしてください');
  });

  it('shows and approves the code in the form the application shows it', async () => {
    await openConsent(' bcdf1234 。');

    expect(screen.getByText('BCDF-1234')).toBeInTheDocument();
    expect(deviceGet).toHaveBeenCalledWith({ query: { user_code: 'BCDF-1234' } });

    verifyPost.mockResolvedValue(makeApiResponse(200, { status: 'approved' }));
    fireEvent.click(screen.getByRole('button', { name: '許可する' }));
    await waitFor(() => expect(verifyPost).toHaveBeenCalledWith({ json: { user_code: 'BCDF-1234', action: 'approve' } }));
  });
});
