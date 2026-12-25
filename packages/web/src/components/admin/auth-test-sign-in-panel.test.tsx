import type { AuthProvider, AuthTestSignInResult } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse } from '@/lib/test-utils/mocks';

/** The panel with its real hooks; only the wire layer and the router are faked. */
const { startPost, resultGet, externalRolesGet, rolesGet, replace } = vi.hoisted(() => ({
  startPost: vi.fn(),
  resultGet: vi.fn(),
  externalRolesGet: vi.fn(),
  rolesGet: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    admin: {
      roles: { $get: rolesGet },
      auth: { providers: { ':name': { 'external-roles': { $get: externalRolesGet }, 'test-sign-in': { $post: startPost, ':code': { $get: resultGet } } } } },
    },
  },
}));
vi.mock('next/navigation', () => {
  const router = { replace };
  const params = new URLSearchParams('name=p&provider=discord&auth_test=abc');
  return { useRouter: () => router, usePathname: () => '/admin/plugins/edit', useSearchParams: () => params };
});

import * as m from '@paraglide/messages.js';
import { AuthTestSignInPanel } from './auth-test-sign-in-panel';

const provider: AuthProvider = {
  name: 'discord',
  plugin: '@crowi/plugin-discord',
  kind: 'oauth2',
  buttonLabel: 'Sign in with Discord',
  configured: true,
  syncsExternalRoles: true,
  directory: 'configured',
  enabled: true,
  linkedUsers: 0,
  usersWithoutOtherSignIn: 0,
  usersNeedingSetup: 0,
};
const ROLE_ID = 'a'.repeat(24);

const RESULT: AuthTestSignInResult = {
  provider: 'discord',
  exchange: { status: 'passed' },
  profile: { status: 'accepted', providerUserId: '4242', email: 'verified' },
  group: { status: 'member', gate: 'admitted' },
  requiredRoles: {
    allowed: true,
    items: [
      { externalId: '111', held: true },
      { externalId: '222', held: false },
    ],
  },
  mappings: { items: [{ externalId: '999', label: 'old staff', roleId: ROLE_ID, held: false }], truncated: false },
  roles: {
    status: 'preview',
    items: [
      { roleId: ROLE_ID, roleName: 'Editors', change: 'leave' },
      { roleId: 'b'.repeat(24), roleName: 'Writers', change: 'refused-limit' },
    ],
  },
};

function renderPanel(props: { provider?: AuthProvider; code?: string | null; error?: string | null } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AuthTestSignInPanel provider={props.provider ?? provider} code={props.code ?? null} error={props.error ?? null} />
    </QueryClientProvider>,
  );
}

const startButton = () => screen.getByRole('button', { name: m['admin.auth_test.start']() });
const check = (title: string) => screen.getByRole('region', { name: title });
const lineOf = (scope: HTMLElement, externalId: string) => within(scope).getByText(externalId).closest('li') as HTMLElement;

const originalLocation = window.location;
const assign = vi.fn();

beforeEach(() => {
  for (const fn of [startPost, resultGet, externalRolesGet, rolesGet, replace, assign]) fn.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { assign } });
  externalRolesGet.mockResolvedValue(
    makeApiResponse(200, {
      status: 'ok',
      roles: [
        { id: '111', name: 'Moderators' },
        { id: '222', name: 'Members' },
      ],
    }),
  );
  rolesGet.mockResolvedValue(makeApiResponse(200, { items: [{ id: ROLE_ID, displayName: 'Editors' }], next: null }));
  resultGet.mockResolvedValue(makeApiResponse(200, RESULT));
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

describe('starting a test sign-in', () => {
  it('sends the start with credentials and moves the browser to the provider', async () => {
    startPost.mockResolvedValue(makeApiResponse(200, { authorizationUrl: 'https://idp.example/authorize' }));
    renderPanel();

    fireEvent.click(startButton());

    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://idp.example/authorize'));
    expect(startPost).toHaveBeenCalledWith({ param: { name: 'discord' } }, { init: { credentials: 'include' } });
    expect(resultGet).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('cannot be started while the provider is not configured', () => {
    renderPanel({ provider: { ...provider, configured: false } });

    expect(startButton()).toBeDisabled();
    expect(screen.getByText(m['admin.auth_test.unconfigured']())).toBeInTheDocument();
  });
});

describe('the result the callback came back with', () => {
  it('shows every check, calls an id the server does not have an error, and removes the code from the URL', async () => {
    renderPanel({ code: 'abc' });

    await screen.findByTestId('auth-test-result');
    expect(resultGet).toHaveBeenCalledWith({ param: { name: 'discord', code: 'abc' } });
    expect(check(m['admin.auth_test.exchange_heading']())).toHaveTextContent(m['admin.auth_test.exchange_passed']());
    const account = check(m['admin.auth_test.profile_heading']());
    expect(account).toHaveTextContent(m['admin.auth_test.profile_accepted']());
    expect(account).toHaveTextContent(m['admin.auth_test.profile_user_id']({ id: '4242' }));
    expect(account).toHaveTextContent(m['admin.auth_test.profile_email_verified']());
    expect(check(m['admin.auth_test.group_heading']({ provider: 'discord' }))).toHaveTextContent(m['admin.auth_test.group_admitted']());

    const required = check(m['admin.auth_test.required_heading']());
    expect(required).toHaveTextContent(m['admin.auth_test.required_allowed']());
    await waitFor(() => expect(lineOf(required, '111')).toHaveTextContent('Moderators'));
    expect(lineOf(required, '111')).toHaveTextContent(m['admin.auth_test.held']());
    expect(lineOf(required, '222')).toHaveTextContent(m['admin.auth_test.not_held']());

    const mapped = check(m['admin.auth_test.mappings_heading']());
    expect(lineOf(mapped, '999')).toHaveTextContent(m['admin.auth_test.missing']());
    expect(lineOf(mapped, '999')).toHaveTextContent('old staff');
    await waitFor(() => expect(lineOf(mapped, '999')).toHaveTextContent(m['admin.auth_test.mapping_role']({ name: 'Editors' })));

    const roles = check(m['admin.auth_test.roles_heading']());
    expect(roles).toHaveTextContent(`Editors${m['admin.auth_test.change_leave']()}`);
    expect(roles).toHaveTextContent(`Writers${m['admin.auth_test.change_refused_limit']()}`);

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/plugins/edit?name=p&provider=discord', { scroll: false }));
  });

  it('does not call an id wrong when there is no bot to list the roles', async () => {
    externalRolesGet.mockResolvedValue(makeApiResponse(200, { status: 'unavailable', reason: 'not-configured' }));
    renderPanel({ code: 'abc' });

    await screen.findByTestId('auth-test-result');
    await waitFor(() => expect(externalRolesGet).toHaveBeenCalled());
    expect(lineOf(check(m['admin.auth_test.mappings_heading']()), '999')).toHaveTextContent(m['admin.auth_test.not_held']());
    expect(screen.queryByText(m['admin.auth_test.missing']())).not.toBeInTheDocument();
  });

  it('shows why a failed exchange ran nothing else', async () => {
    resultGet.mockResolvedValue(
      makeApiResponse(200, {
        provider: 'discord',
        exchange: { status: 'failed', reason: 'exchange_failed' },
        profile: { status: 'not-run' },
        group: null,
        requiredRoles: null,
        mappings: null,
        roles: { status: 'not-applied', reason: 'sign-in-refused' },
      }),
    );
    renderPanel({ code: 'abc' });

    await screen.findByTestId('auth-test-result');
    expect(check(m['admin.auth_test.exchange_heading']())).toHaveTextContent(m['admin.auth_test.exchange_exchange_failed']());
    expect(check(m['admin.auth_test.profile_heading']())).toHaveTextContent(m['admin.auth_test.profile_not_run']());
    expect(check(m['admin.auth_test.roles_heading']())).toHaveTextContent(m['admin.auth_test.roles_sign_in_refused']());
    expect(externalRolesGet).not.toHaveBeenCalled();
  });

  it('says the result is gone when it cannot be read any more', async () => {
    resultGet.mockResolvedValue(makeApiResponse(404, { error: { code: 'NOT_FOUND', message: 'x' } }));
    renderPanel({ code: 'abc' });

    expect(await screen.findByText(m['admin.auth_test.result_gone']())).toBeInTheDocument();
    await waitFor(() => expect(replace).toHaveBeenCalled());
  });

  it.each([
    ['invalid_state', () => m['admin.auth_test.invalid_state']()],
    ['session_changed', () => m['admin.auth_test.session_changed']()],
  ])('explains %s and removes it from the URL', async (error, text) => {
    renderPanel({ error });

    expect(screen.getByText(text())).toBeInTheDocument();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/plugins/edit?name=p&provider=discord', { scroll: false }));
    expect(resultGet).not.toHaveBeenCalled();
  });
});
