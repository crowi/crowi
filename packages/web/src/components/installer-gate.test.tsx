import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { installerGet, replace, pathname } = vi.hoisted(() => ({ installerGet: vi.fn(), replace: vi.fn(), pathname: { current: '/some/page' } }));
vi.mock('@/lib/api-client', () => ({ apiClient: { installer: { $get: installerGet } } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }), usePathname: () => pathname.current }));

import { InstallerGate } from './installer-gate';

const renderGate = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <InstallerGate>
        <p>wiki content</p>
      </InstallerGate>
    </QueryClientProvider>,
  );

beforeEach(() => {
  localStorage.clear();
  installerGet.mockReset();
  replace.mockReset();
  pathname.current = '/some/page';
  installerGet.mockResolvedValue({ ok: true, json: async () => ({ status: 'already_installed' }) });
});
afterEach(cleanup);

describe('InstallerGate', () => {
  it('does not ask the server for the install status once this browser has seen the instance installed', async () => {
    localStorage.setItem('crowi:installed', '1');
    renderGate();

    expect(await screen.findByText('wiki content')).toBeInTheDocument();
    expect(installerGet).not.toHaveBeenCalled();
  });

  it('asks the server on a first visit and remembers the answer', async () => {
    renderGate();

    expect(await screen.findByText('wiki content')).toBeInTheDocument();
    expect(installerGet).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(localStorage.getItem('crowi:installed')).toBe('1'));
  });

  it('sends a first visitor of a fresh instance to the installer', async () => {
    installerGet.mockResolvedValue({ ok: true, json: async () => ({ status: 'installer_required' }) });
    renderGate();

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/installer'));
    expect(screen.queryByText('wiki content')).not.toBeInTheDocument();
  });

  it('sends a browser that knows the instance is installed from the installer back home without asking the server', async () => {
    localStorage.setItem('crowi:installed', '1');
    pathname.current = '/installer';
    renderGate();

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
    expect(installerGet).not.toHaveBeenCalled();
  });

  it('asks the server when the browser refuses storage access', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    try {
      const { useInstallerStatus } = await import('@/lib/use-installer-status');
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const Probe = () => <p>{useInstallerStatus().data?.status ?? 'loading'}</p>;
      render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
      expect(await screen.findByText('already_installed')).toBeInTheDocument();
      expect(installerGet).toHaveBeenCalledTimes(1);
    } finally {
      getItem.mockRestore();
    }
  });
});
