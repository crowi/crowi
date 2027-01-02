import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as m from '@paraglide/messages.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AppInfoQuery, makeAppInfo } from '@/lib/use-app-info.test-helpers';

// RegisterForm reads /app/info to decide whether self-service registration
// is open. Mock the hook (and the api client it would call on submit) so the
// test is pure layout — no react-query, no network. Paraglide messages are
// the real compiled output (aliased in vitest.config.ts), so the rendered
// copy matches production.
const { useAppInfo, useAuthProviders, buildProviderStartUrl } = vi.hoisted(() => ({
  useAppInfo: vi.fn(),
  useAuthProviders: vi.fn(),
  buildProviderStartUrl: vi.fn(),
}));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo }));
vi.mock('@/lib/use-auth-providers', () => ({ useAuthProviders }));
vi.mock('@/lib/auth-handoff', () => ({ buildProviderStartUrl }));
vi.mock('@/lib/api-client', () => ({ apiClient: {} }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }) }));

import { RegisterForm } from './register-form';

const mockAppInfo = (state: AppInfoQuery) => {
  useAppInfo.mockReturnValue(state);
};

afterEach(cleanup);

describe('RegisterForm registration-closed guard', () => {
  it('shows the invite-only notice (no form) when canSelfRegister is false', () => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: false }), isLoading: false, isError: false });
    render(<RegisterForm />);

    // Invite-only card + a way back to sign in, instead of the form.
    expect(screen.getByText('登録は招待制です')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /サインインに戻る/ })).toHaveAttribute('href', '/login');
    expect(screen.queryByLabelText('ユーザーID')).not.toBeInTheDocument();
  });

  it('shows the registration form when canSelfRegister is true (Open / Restricted)', () => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false });
    render(<RegisterForm />);

    expect(screen.getByLabelText('ユーザーID')).toBeInTheDocument();
    expect(screen.queryByText('登録は招待制です')).not.toBeInTheDocument();
  });

  it('fails open and shows the form when the /app/info fetch errors', () => {
    mockAppInfo({ data: undefined, isLoading: false, isError: true });
    render(<RegisterForm />);

    expect(screen.getByLabelText('ユーザーID')).toBeInTheDocument();
    expect(screen.queryByText('登録は招待制です')).not.toBeInTheDocument();
  });

  it('renders the skeleton (neither form nor notice) while /app/info is loading', () => {
    mockAppInfo({ data: undefined, isLoading: true, isError: false });
    render(<RegisterForm />);

    expect(screen.queryByLabelText('ユーザーID')).not.toBeInTheDocument();
    expect(screen.queryByText('登録は招待制です')).not.toBeInTheDocument();
  });
});

describe('RegisterForm on an external-only wiki', () => {
  const externalOnly = () => mockAppInfo({ data: makeAppInfo({ canSelfRegister: false, registration: 'external-only' }), isLoading: false, isError: false });
  const noForm = () => {
    expect(screen.queryByLabelText('ユーザーID')).not.toBeInTheDocument();
    expect(screen.queryByText('登録は招待制です')).not.toBeInTheDocument();
  };

  it('offers the provider buttons alone, starting the same way as the login screen', async () => {
    externalOnly();
    useAuthProviders.mockReturnValue({ data: [{ name: 'google', buttonLabel: 'Google' }], isLoading: false, isError: false });
    buildProviderStartUrl.mockRejectedValue(new Error('no key'));
    render(<RegisterForm />);

    noForm();
    expect(screen.getByText(m['auth.register.external_lead']())).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: m['auth.providers.sign_in_with']({ provider: 'Google' }) }));
    await waitFor(() => expect(screen.getByText(m['auth.providers.load_failed']())).toBeInTheDocument());
    expect(buildProviderStartUrl).toHaveBeenCalledWith('google', '/');
  });

  it('says that nobody can register when no provider is usable', () => {
    externalOnly();
    useAuthProviders.mockReturnValue({ data: [], isLoading: false, isError: false });
    render(<RegisterForm />);

    noForm();
    expect(screen.getByText(m['auth.register.external_unavailable']())).toBeInTheDocument();
  });

  it('offers a retry, not a refusal, when the list cannot be read', () => {
    externalOnly();
    const refetch = vi.fn();
    useAuthProviders.mockReturnValue({ data: undefined, isLoading: false, isError: true, refetch });
    render(<RegisterForm />);

    expect(screen.queryByText(m['auth.register.external_unavailable']())).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: m['auth.register.retry']() }));
    expect(refetch).toHaveBeenCalled();
  });
});
