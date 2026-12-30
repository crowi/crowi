import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import * as m from '@paraglide/messages.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Hooks are mocked so this stays a pure component test; Paraglide messages are the real compiled output (aliased in vitest.config.ts), so assertions match the rendered copy — same technique as `linked-accounts-section.test.tsx`.
const { useOAuthSessions, useDeleteOAuthSession, mutateAsync } = vi.hoisted(() => ({
  useOAuthSessions: vi.fn(),
  useDeleteOAuthSession: vi.fn(),
  mutateAsync: vi.fn(),
}));

vi.mock('@/lib/use-oauth-sessions', () => ({
  useOAuthSessions,
  useDeleteOAuthSession,
}));

import { OAuthSessionsSection } from './oauth-sessions-section';

const SESSION = {
  id: 's1',
  clientId: 'crowi-cli',
  clientName: 'Crowi CLI',
  scopes: ['pages:read', 'pages:write'],
  authorizedAt: '2026-01-01T00:00:00.000Z',
  lastRefreshedAt: '2026-01-05T00:00:00.000Z',
  expiresAt: '2026-01-05T01:00:00.000Z',
  resource: null,
  external: false,
  clientHost: null,
  clientStatus: 'active',
  blockedByPolicy: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  useOAuthSessions.mockReturnValue({ data: { oauthSessions: [SESSION] }, isLoading: false, error: null });
  useDeleteOAuthSession.mockReturnValue({ mutateAsync, isPending: false });
  mutateAsync.mockResolvedValue(SESSION);
});

afterEach(cleanup);

describe('OAuthSessionsSection', () => {
  it('shows a loading spinner while the list is loading', () => {
    useOAuthSessions.mockReturnValue({ data: undefined, isLoading: true, error: null });
    const { container } = render(<OAuthSessionsSection />);
    expect(container.querySelector('.animate-spin')).toBeInTheDocument();
  });

  it('shows a fetch-failed message on error', () => {
    useOAuthSessions.mockReturnValue({ data: undefined, isLoading: false, error: new Error('boom') });
    render(<OAuthSessionsSection />);
    expect(screen.getByText('認証済みアプリの取得に失敗しました。')).toBeInTheDocument();
  });

  it('shows the empty state when there are no sessions', () => {
    useOAuthSessions.mockReturnValue({ data: { oauthSessions: [] }, isLoading: false, error: null });
    render(<OAuthSessionsSection />);
    expect(screen.getByText('認証済みアプリはまだありません。')).toBeInTheDocument();
  });

  it('lists each app with what it can do in words, its last use and when it was connected', () => {
    render(<OAuthSessionsSection />);
    expect(screen.getByText('Crowi CLI')).toBeInTheDocument();
    expect(screen.getByText('ページの読み書き')).toBeInTheDocument();
    expect(screen.getByText(/^最後の利用 2026\/01\/05 .* · 2026\/01\/01 .*に接続$/)).toBeInTheDocument();
    expect(screen.queryByText(/pages:read|有効期限/)).not.toBeInTheDocument();
  });

  it('does not call the mutation before the confirm dialog is accepted', () => {
    render(<OAuthSessionsSection />);
    fireEvent.click(screen.getByRole('button', { name: '失効' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('calls the mutation with the tip id only after confirming', () => {
    render(<OAuthSessionsSection />);
    fireEvent.click(screen.getByRole('button', { name: '失効' }));
    fireEvent.click(screen.getByRole('button', { name: '失効する' }));
    expect(mutateAsync).toHaveBeenCalledWith('s1');
  });

  it('cancelling the dialog never calls the mutation', () => {
    render(<OAuthSessionsSection />);
    fireEvent.click(screen.getByRole('button', { name: '失効' }));
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['a general-API connection', null, /完全に使えなくなるまで、既定で最長 1 時間かかります。/],
    ['an MCP-bound connection', 'https://wiki.example.com/api/mcp', /すぐに使えなくなります。/],
  ] as const)('the revoke confirmation describes when %s stops working', (_label, resource, text) => {
    useOAuthSessions.mockReturnValue({ data: { oauthSessions: [{ ...SESSION, resource }] }, isLoading: false, error: null });
    render(<OAuthSessionsSection />);
    fireEvent.click(screen.getByRole('button', { name: '失効' }));
    const dialog = within(screen.getByRole('alertdialog'));
    expect(dialog.getByText(text)).toBeInTheDocument();
    expect(dialog.queryByText(resource === null ? /すぐに/ : /1 時間/)).not.toBeInTheDocument();
  });

  it('shows a revoke-failed message when the mutation rejects', async () => {
    mutateAsync.mockRejectedValue(new Error('server exploded'));
    render(<OAuthSessionsSection />);
    fireEvent.click(screen.getByRole('button', { name: '失効' }));
    fireEvent.click(screen.getByRole('button', { name: '失効する' }));

    expect(await screen.findByText('認証済みアプリの失効に失敗しました。もう一度お試しください。')).toBeInTheDocument();
  });

  it('shows the host of an external app, marks unusable connections and keeps revoke', () => {
    const external = {
      ...SESSION,
      id: 's2',
      clientId: 'https://chatgpt.com/oauth/client.json',
      clientName: 'ChatGPT',
      external: true,
      clientHost: 'chatgpt.com',
      resource: 'https://wiki.example.com/api/mcp',
    };
    const revoked = { ...external, id: 's3', clientName: 'Revoked app', clientStatus: 'revoked', blockedByPolicy: true };
    const blocked = { ...external, id: 's5', clientName: 'Stopped app', blockedByPolicy: true };
    const unknown = { ...SESSION, id: 's4', clientName: 'gone-client', clientStatus: 'unknown' };
    useOAuthSessions.mockReturnValue({ data: { oauthSessions: [SESSION, external, revoked, unknown, blocked] }, isLoading: false, error: null });
    render(<OAuthSessionsSection />);

    const [seededRow, externalRow, revokedRow, unknownRow, blockedRow] = screen.getAllByRole('listitem').map((row) => within(row));
    expect(seededRow.queryByText('chatgpt.com')).not.toBeInTheDocument();
    expect(seededRow.queryByText(/使えません/)).not.toBeInTheDocument();
    expect(externalRow.getByText('chatgpt.com')).toBeInTheDocument();
    expect(externalRow.queryByText(/api\/mcp/)).not.toBeInTheDocument();
    expect(externalRow.queryByText(/使えません/)).not.toBeInTheDocument();
    expect(revokedRow.getByText(m['me.oauth_sessions.unusable_revoked']())).toBeInTheDocument();
    expect(unknownRow.getByText(m['me.oauth_sessions.unusable_unknown']())).toBeInTheDocument();
    const stopped = m['me.oauth_sessions.blocked_by_policy']();
    expect(blockedRow.getByText(stopped)).toBeInTheDocument();
    for (const row of [externalRow, revokedRow]) expect(row.queryByText(stopped)).not.toBeInTheDocument();
    for (const row of [revokedRow, unknownRow, blockedRow]) expect(row.getByRole('button', { name: '失効' })).toBeEnabled();
    // Each row's only control is revoke: there is no way to raise a connection's access here.
    expect(screen.getAllByRole('button')).toHaveLength(5);
  });
});
