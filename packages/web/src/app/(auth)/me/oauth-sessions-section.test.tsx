import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { m } from '@paraglide/messages.js';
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

  it('lists clientName, scopes, and all 3 timestamps for each session', () => {
    render(<OAuthSessionsSection />);
    expect(screen.getByText('Crowi CLI')).toBeInTheDocument();
    expect(screen.getByText('pages:read')).toBeInTheDocument();
    expect(screen.getByText('pages:write')).toBeInTheDocument();
    expect(screen.getByText(/認証日時 2026/)).toBeInTheDocument();
    expect(screen.getByText(/最終更新 2026/)).toBeInTheDocument();
    expect(screen.getByText(/有効期限 2026/)).toBeInTheDocument();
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
    ['a general-API connection', null, /発行済みのアクセストークンは有効期限 \(既定 1 時間\) まで引き続き利用できます。/],
    ['an MCP-bound connection', 'https://wiki.example.com/api/mcp', /この接続のアクセストークンは、次の要求から使えなくなります。/],
  ] as const)('the revoke confirmation describes when %s stops working', (_label, resource, text) => {
    useOAuthSessions.mockReturnValue({ data: { oauthSessions: [{ ...SESSION, resource }] }, isLoading: false, error: null });
    render(<OAuthSessionsSection />);
    fireEvent.click(screen.getByRole('button', { name: '失効' }));
    const dialog = within(screen.getByRole('alertdialog'));
    expect(dialog.getByText(text)).toBeInTheDocument();
    expect(dialog.queryByText(resource === null ? /次の要求から/ : /有効期限 \(既定 1 時間\)/)).not.toBeInTheDocument();
  });

  it('shows a revoke-failed message when the mutation rejects', async () => {
    mutateAsync.mockRejectedValue(new Error('server exploded'));
    render(<OAuthSessionsSection />);
    fireEvent.click(screen.getByRole('button', { name: '失効' }));
    fireEvent.click(screen.getByRole('button', { name: '失効する' }));

    expect(await screen.findByText('認証済みアプリの失効に失敗しました。もう一度お試しください。')).toBeInTheDocument();
  });

  // AC-7: "last refreshed" is refresh time (not last API access), and the web login session is not part of this list.
  it('explains that "last refreshed" is refresh time, not last API access, and that the web session is excluded (AC-7)', () => {
    render(<OAuthSessionsSection />);
    expect(screen.getByText('「最終更新」は refresh token が最後にローテーションされた日時であり、API の最終アクセス日時ではありません。')).toBeInTheDocument();
    expect(screen.getByText('web のログインセッションはこの一覧に表示されません。')).toBeInTheDocument();
  });

  // AC-11: revoking stops future refreshes of the whole sign-in family, but an
  // already-issued access token keeps working until its TTL.
  it('explains that revoke stops future refreshes of the whole sign-in while an issued access token stays usable until its TTL (AC-11)', () => {
    render(<OAuthSessionsSection />);
    expect(
      screen.getByText(
        '失効すると、同じサインインから派生したすべてのアクセストークンの更新が止まります。発行済みのアクセストークンは有効期限 (既定 1 時間) まで引き続き利用できます。',
      ),
    ).toBeInTheDocument();
  });

  // AC-14: a concurrent-refresh fork leaves multiple rows of the same
  // sign-in; revoking any one of them ends the whole sign-in.
  it('explains that a concurrent-refresh fork leaves several rows and revoking any one ends the sign-in (AC-14)', () => {
    render(<OAuthSessionsSection />);
    expect(
      screen.getByText(
        /同じサインインの行が有効期限まで複数残ることがありますが、そのどれか 1 行を失効させればサインイン全体が切れます。別々のサインインは別の系列として扱われ/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/個別に失効/)).not.toBeInTheDocument();
  });

  // AC-15: an ordinary rotation's transient 2-row state converges on
  // refetch and is distinct from the AC-14 fork.
  it('explains that an ordinary rotation’s temporary extra row converges on reload and is not a fork (AC-15)', () => {
    render(<OAuthSessionsSection />);
    expect(
      screen.getByText(/通常のトークン更新中は同じアプリの行が一時的に複数表示されることがありますが、再読み込みすると 1 行に収束します。/),
    ).toBeInTheDocument();
  });

  it('marks external and unusable connections and keeps revoke', () => {
    const external = {
      ...SESSION,
      id: 's2',
      clientId: 'https://chatgpt.com/oauth/client.json',
      clientName: 'ChatGPT',
      external: true,
      clientHost: 'chatgpt.com',
      resource: 'https://wiki.example.com/api/mcp',
    };
    const revoked = { ...external, id: 's3', clientName: 'Revoked app', clientStatus: 'revoked' };
    const unknown = { ...SESSION, id: 's4', clientName: 'gone-client', clientStatus: 'unknown' };
    useOAuthSessions.mockReturnValue({ data: { oauthSessions: [SESSION, external, revoked, unknown] }, isLoading: false, error: null });
    render(<OAuthSessionsSection />);

    const [seededRow, externalRow, revokedRow, unknownRow] = screen.getAllByRole('listitem').map((row) => within(row));
    const badge = m['me.oauth_sessions.external_badge']();
    expect(seededRow.queryByText(badge)).not.toBeInTheDocument();
    expect(seededRow.queryByText(/使えません/)).not.toBeInTheDocument();
    expect(externalRow.getByText(badge)).toBeInTheDocument();
    expect(externalRow.getByText(/: chatgpt\.com$/)).toBeInTheDocument();
    expect(externalRow.getByText(/https:\/\/wiki\.example\.com\/api\/mcp/)).toBeInTheDocument();
    expect(externalRow.queryByText(/使えません/)).not.toBeInTheDocument();
    expect(revokedRow.getByText(m['me.oauth_sessions.unusable_revoked']())).toBeInTheDocument();
    expect(unknownRow.getByText(m['me.oauth_sessions.unusable_unknown']())).toBeInTheDocument();
    for (const row of [revokedRow, unknownRow]) expect(row.getByRole('button', { name: '失効' })).toBeEnabled();
    // Each row's only control is revoke: there is no way to raise a connection's access here.
    expect(screen.getAllByRole('button')).toHaveLength(4);
  });
});
