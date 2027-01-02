import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ISSUABLE_SCOPES, isExplicitPermissionScope } from '@crowi/api-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';

// Hooks are mocked so this stays a pure component test; Paraglide messages are the real compiled output (aliased in vitest.config.ts), so assertions match the rendered copy.
const { useAccessTokens, useCreateAccessToken, useDeleteAccessToken, createMutateAsync } = vi.hoisted(() => ({
  useAccessTokens: vi.fn(),
  useCreateAccessToken: vi.fn(),
  useDeleteAccessToken: vi.fn(),
  createMutateAsync: vi.fn(),
}));

vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1', email: 'taro@example.com' } }) }));
vi.mock('@/components/recent-sign-in', () => ({
  RecentSignIn: ({ onSignedIn, onCancel }: { onSignedIn: () => void; onCancel: () => void }) => (
    <>
      <button type="button" onClick={onSignedIn}>
        sign-in-done
      </button>
      <button type="button" onClick={onCancel}>
        sign-in-cancel
      </button>
    </>
  ),
}));

vi.mock('@/lib/use-access-tokens', async () => ({
  AccessTokenRecentAuthError: (await vi.importActual<typeof import('@/lib/use-access-tokens')>('@/lib/use-access-tokens')).AccessTokenRecentAuthError,
  useAccessTokens,
  useCreateAccessToken,
  useDeleteAccessToken,
}));

import { AccessTokenRecentAuthError } from '@/lib/use-access-tokens';
import { AccessTokensSection } from './access-tokens-section';

// Explicit permission scopes are covered by neither umbrella, so each is ticked on its own.
const EXPLICIT = ISSUABLE_SCOPES.filter(isExplicitPermissionScope);
const RESOURCE_READS = ISSUABLE_SCOPES.filter((s) => s.endsWith(':read') && !isExplicitPermissionScope(s));
const WRITES = ISSUABLE_SCOPES.filter((s) => s === 'write' || s.endsWith(':write'));

beforeEach(() => {
  vi.clearAllMocks();
  useAccessTokens.mockReturnValue({ data: { accessTokens: [] }, isLoading: false, error: null });
  useCreateAccessToken.mockReturnValue({ mutateAsync: createMutateAsync, isPending: false });
  useDeleteAccessToken.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  createMutateAsync.mockResolvedValue({ token: 'crowi_pat_xxx' });
});

afterEach(cleanup);

const openDialog = () => {
  render(<AccessTokensSection />);
  fireEvent.click(screen.getByRole('button', { name: '新しいトークン' }));
};

const checkbox = (scope: string): HTMLInputElement => {
  const label = screen.getByText(scope, { selector: 'span.font-mono' }).closest('label');
  const input = label?.querySelector('input[type="checkbox"]');
  if (!(input instanceof HTMLInputElement)) throw new Error(`no checkbox for ${scope}`);
  return input;
};

const click = (scope: string) => fireEvent.click(checkbox(scope));

const expectFixed = (scope: string) => {
  expect(checkbox(scope).checked, scope).toBe(true);
  expect(checkbox(scope).disabled, scope).toBe(true);
};

const expectEditable = (scope: string, checked: boolean) => {
  expect(checkbox(scope).checked, scope).toBe(checked);
  expect(checkbox(scope).disabled, scope).toBe(false);
};

const create = async () => {
  fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'my token' } });
  fireEvent.click(screen.getByRole('button', { name: 'トークンを作成' }));
};

describe('AccessTokensSection scope picker', () => {
  it('opens with only read ticked and the resource reads fixed (AC-1)', () => {
    openDialog();
    expectEditable('read', true);
    for (const s of RESOURCE_READS) expectFixed(s);
    for (const s of WRITES) expectEditable(s, false);
    for (const s of EXPLICIT) expectEditable(s, false);
  });

  it('ticking write fixes every other scope apart from the explicit permission scopes (AC-2)', () => {
    openDialog();
    click('write');
    expectEditable('write', true);
    for (const s of ISSUABLE_SCOPES.filter((x) => x !== 'write' && !isExplicitPermissionScope(x))) expectFixed(s);
    for (const s of EXPLICIT) expectEditable(s, false);
  });

  it('unticking write leaves everything checked and editable except the resource reads read covers (AC-3)', () => {
    openDialog();
    click('write');
    click('write');
    expectEditable('write', false);
    for (const s of RESOURCE_READS) expectFixed(s);
    for (const s of ISSUABLE_SCOPES.filter((x) => x !== 'write' && !RESOURCE_READS.includes(x) && !isExplicitPermissionScope(x))) expectEditable(s, true);
    for (const s of EXPLICIT) expectEditable(s, false);
  });

  it('unticking read leaves the resource reads checked and individually removable (AC-4)', () => {
    openDialog();
    click('read');
    expectEditable('read', false);
    for (const s of RESOURCE_READS) expectEditable(s, true);
    click('comments:read');
    expectEditable('comments:read', false);
    for (const s of RESOURCE_READS.filter((x) => x !== 'comments:read')) expectEditable(s, true);
  });

  it('pages:write fixes pages:read, and unticking it leaves pages:read checked and editable (AC-5)', () => {
    openDialog();
    click('read');
    click('pages:write');
    expectFixed('pages:read');
    expectEditable('comments:read', true);
    click('pages:write');
    expectEditable('pages:read', true);
  });

  it('sends ["read"] for the default selection (AC-6)', async () => {
    openDialog();
    await create();
    await waitFor(() => expect(createMutateAsync).toHaveBeenCalledTimes(1));
    expect(createMutateAsync.mock.calls[0][0].scopes).toEqual(['read']);
  });

  it('sends ["read", "write"] after ticking write (AC-6)', async () => {
    openDialog();
    click('write');
    await create();
    await waitFor(() => expect(createMutateAsync).toHaveBeenCalledTimes(1));
    expect(createMutateAsync.mock.calls[0][0].scopes).toEqual(['read', 'write']);
  });

  it('sends ["pages:write"] for pages:read + pages:write (AC-6)', async () => {
    openDialog();
    click('read');
    for (const s of RESOURCE_READS.filter((x) => x !== 'pages:read')) click(s);
    click('pages:write');
    await create();
    await waitFor(() => expect(createMutateAsync).toHaveBeenCalledTimes(1));
    expect(createMutateAsync.mock.calls[0][0].scopes).toEqual(['pages:write']);
  });

  it('refuses to create with nothing selected (AC-7)', async () => {
    openDialog();
    click('read');
    for (const s of RESOURCE_READS) click(s);
    for (const s of ISSUABLE_SCOPES) expect(checkbox(s).checked, s).toBe(false);
    await create();
    expect(await screen.findByText('スコープを 1 つ以上選択してください。')).toBeInTheDocument();
    expect(createMutateAsync).not.toHaveBeenCalled();
  });

  it('describes what read and write cover (AC-8)', () => {
    openDialog();
    expect(checkbox('read').closest('label')).toHaveTextContent('すべての読み取り');
    expect(checkbox('write').closest('label')).toHaveTextContent('すべての書き込みと読み取り');
    expect(m['me.access_tokens.scope_read_all_hint']({}, { locale: 'en' })).toBe('All read access');
    expect(m['me.access_tokens.scope_write_all_hint']({}, { locale: 'en' })).toBe('All read and write access');
  });

  it('offers the feed scopes with hints, covered by the umbrellas and promoted when write is unticked', () => {
    openDialog();
    expect(checkbox('feeds:read').closest('label')).toHaveTextContent(m['me.access_tokens.scope_feeds_read_hint']());
    expect(checkbox('feeds:write').closest('label')).toHaveTextContent(m['me.access_tokens.scope_feeds_write_hint']());
    expectFixed('feeds:read');
    expectEditable('feeds:write', false);
    click('write');
    expectFixed('feeds:read');
    expectFixed('feeds:write');
    click('write');
    expectEditable('feeds:write', true);
    expectFixed('feeds:read');
  });

  it('lets an explicit permission scope be ticked on its own, sent alongside the umbrella, with its hint', async () => {
    openDialog();
    expect(checkbox('roles:read').closest('label')).toHaveTextContent(m['oauth.consent.scope_roles_read']());
    click('roles:read');
    expectEditable('roles:read', true);
    await create();
    await waitFor(() => expect(createMutateAsync).toHaveBeenCalledTimes(1));
    expect(createMutateAsync.mock.calls[0][0].scopes).toEqual(expect.arrayContaining(['read', 'roles:read']));
    expect(createMutateAsync.mock.calls[0][0].scopes).toHaveLength(2);
  });
});

describe('AccessTokensSection recent sign-in', () => {
  const prompt = () => screen.queryByText(m['me.access_tokens.sign_in_again']({ email: 'taro@example.com' }));

  it('signs in again in the dialog and resends what was entered once', async () => {
    createMutateAsync.mockRejectedValueOnce(new AccessTokenRecentAuthError());
    openDialog();
    click('write');
    await create();
    await waitFor(() => expect(prompt()).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'sign-in-done' }));

    await waitFor(() => expect(screen.getByDisplayValue('crowi_pat_xxx')).toBeInTheDocument());
    expect(createMutateAsync).toHaveBeenCalledTimes(2);
    const [[first], [second]] = createMutateAsync.mock.calls;
    expect([second.name, second.scopes]).toEqual(['my token', first.scopes]);
    expect(first.scopes).toContain('write');
  });

  it('goes back to the filled form without sending when the sign-in is cancelled', async () => {
    createMutateAsync.mockRejectedValueOnce(new AccessTokenRecentAuthError());
    openDialog();
    await create();
    await waitFor(() => expect(prompt()).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'sign-in-cancel' }));

    expect(prompt()).not.toBeInTheDocument();
    expect(screen.getByLabelText('名前')).toHaveValue('my token');
    expect(createMutateAsync).toHaveBeenCalledTimes(1);
  });
});
