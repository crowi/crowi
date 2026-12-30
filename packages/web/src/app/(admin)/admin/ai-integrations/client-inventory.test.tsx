import type { AiIntegrationClient } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeApiResponse } from '@/lib/test-utils/mocks';

const hooks = vi.hoisted(() => ({
  clients: vi.fn(),
  connections: vi.fn(),
  revoke: vi.fn(),
  revokePost: vi.fn(),
  RequestError: class extends Error {
    constructor(
      readonly status: number,
      readonly fieldErrors: Record<string, string[]> = {},
      readonly reason: string | null = null,
    ) {
      super('refused');
    }
  },
}));
vi.mock('@/lib/use-admin-ai-integrations', () => ({
  AiIntegrationRequestError: hooks.RequestError,
  useAdminAiIntegrationClients: hooks.clients,
  useAdminAiIntegrationConnections: hooks.connections,
  useRevokeAdminAiIntegrationClient: () => ({ mutateAsync: hooks.revoke, isPending: false }),
}));
vi.mock('@/lib/api-client', () => ({ apiClient: { admin: { 'ai-integrations': { clients: { revoke: { $post: hooks.revokePost } } } } } }));

import { AiIntegrationClientInventory } from './client-inventory';

const HOSTILE_NAME = '<img src=x onerror=alert(1)>';
const DATE = '2026-01-02T03:04:05.000Z';

const client = (over: Partial<AiIntegrationClient>): AiIntegrationClient => ({
  clientId: 'https://chatgpt.com/oauth/client.json',
  source: 'cimd',
  status: 'active',
  displayName: 'ChatGPT',
  metadataHost: 'chatgpt.com',
  redirectUris: ['https://chatgpt.com/cb'],
  allowedScopes: ['pages:read'],
  requestedBy: null,
  revokedBy: null,
  revokedAt: null,
  lastAuthorizedAt: null,
  lastUsedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  connectionCount: 0,
  connectedUserCount: 0,
  blockedByPolicy: false,
  ...over,
});
const seeded = (over: Partial<AiIntegrationClient> = {}) =>
  client({
    clientId: 'crowi-cli',
    displayName: 'Crowi CLI',
    source: 'seeded',
    metadataHost: null,
    redirectUris: ['http://127.0.0.1', 'http://localhost'],
    allowedScopes: ['read', 'write', 'pages:read', 'page-access:propose'],
    ...over,
  });

const showClients = (...clients: AiIntegrationClient[]) =>
  hooks.clients.mockReturnValue({ data: { clients, truncated: false }, isLoading: false, error: null });
const section = (name: string) => within(screen.getByRole('region', { name }));
const EXTERNAL = () => m['admin.ai_integrations.section_external']();
const SEEDED = () => m['admin.ai_integrations.section_seeded']();
/** The `details` element of the client whose summary contains `text`. */
const item = (text: string) => {
  const summary = screen.getAllByText(text)[0].closest('summary');
  const details = summary?.parentElement;
  if (!(details instanceof HTMLDetailsElement) || !summary) throw new Error(`no client item for ${text}`);
  return { details, summary, inside: within(details) };
};
const open = (text: string) => {
  const found = item(text);
  found.details.open = true;
  return found;
};
const button = (name: string) => ({ name });

beforeEach(() => {
  vi.clearAllMocks();
  hooks.revoke.mockResolvedValue({});
});
afterEach(cleanup);

describe('AiIntegrationClientInventory', () => {
  it('lists external services and the official apps in two sections, each client in two closed lines', () => {
    showClients(
      seeded({ lastUsedAt: DATE, connectionCount: 2, connectedUserCount: 1 }),
      client({ displayName: HOSTILE_NAME, connectedUserCount: 3, connectionCount: 4, lastUsedAt: DATE }),
      client({ clientId: 'https://claude.ai/c', displayName: 'Claude', metadataHost: 'claude.ai' }),
    );
    const { container } = render(<AiIntegrationClientInventory />);

    const headings = screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
    expect(headings).toEqual([EXTERNAL(), SEEDED()]);
    // Each client is one `details` (role group).
    expect(section(EXTERNAL()).getAllByRole('group')).toHaveLength(2);
    expect(section(SEEDED()).getAllByRole('group')).toHaveLength(1);
    expect(section(EXTERNAL()).getByText(m['admin.ai_integrations.connections_help']())).toBeInTheDocument();

    // Remote values stay text.
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();

    const hostile = item(HOSTILE_NAME);
    expect(hostile.summary).toHaveTextContent(HOSTILE_NAME);
    expect(hostile.summary).toHaveTextContent('chatgpt.com');
    expect(hostile.summary).toHaveTextContent(m['admin.ai_integrations.users_count']({ count: 3 }));
    expect(hostile.summary).toHaveTextContent(
      m['admin.ai_integrations.last_used']({ date: new Date(DATE).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }) }),
    );
    expect(hostile.summary).toHaveTextContent(m['admin.ai_integrations.details']());
    expect(hostile.details.open).toBe(false);
    expect(hostile.inside.getByText(m['admin.ai_integrations.field_client_id']())).not.toBeVisible();

    const claude = item('Claude');
    expect(claude.summary).toHaveTextContent(m['admin.ai_integrations.users_none']());
    expect(claude.summary).not.toHaveTextContent(m['admin.ai_integrations.last_used']({ date: '' }).trim());

    // An official app shows its name only.
    const cli = item('Crowi CLI');
    expect(cli.summary.textContent).not.toMatch(/localhost|127\.0\.0\.1/);
    expect(cli.summary).toHaveTextContent(m['admin.ai_integrations.users_count']({ count: 1 }));

    // Nothing approves or adds a client any more.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /承認|追加/ })).not.toBeInTheDocument();
    expect(container.textContent).not.toContain('—');
  });

  it('says so when no external service has connected', () => {
    showClients(seeded());
    render(<AiIntegrationClientInventory />);
    expect(section(EXTERNAL()).getByText(m['admin.ai_integrations.external_empty']())).toBeInTheDocument();
    expect(section(SEEDED()).getByText('Crowi CLI')).toBeVisible();
  });

  it('opens to the rows that have a value, in order', () => {
    showClients(
      client({ displayName: 'Bare' }),
      client({
        clientId: 'https://claude.ai/full',
        displayName: 'Full',
        status: 'revoked',
        redirectUris: ['https://claude.ai/a', 'https://claude.ai/b'],
        allowedScopes: ['pages:read', 'pages:write'],
        requestedBy: { id: 'u1', name: 'Member', username: 'member' },
        lastAuthorizedAt: DATE,
        lastUsedAt: DATE,
        revokedBy: { id: 'u2', name: null, username: null },
        revokedAt: DATE,
      }),
    );
    const { container } = render(<AiIntegrationClientInventory />);
    const labels = (details: HTMLDetailsElement) => [...details.querySelectorAll('dt')].map((dt) => dt.textContent);

    const bare = open('Bare');
    expect(bare.inside.getByText(m['admin.ai_integrations.field_client_id']())).toBeVisible();
    expect(labels(bare.details)).toEqual([
      m['admin.ai_integrations.field_client_id'](),
      m['admin.ai_integrations.field_redirects'](),
      m['admin.ai_integrations.field_scopes'](),
      m['admin.ai_integrations.field_created_at'](),
    ]);
    expect(bare.inside.getByText('ページの読み取り')).toBeInTheDocument();
    expect(bare.inside.queryByText(m['admin.ai_integrations.last_used_help']())).not.toBeInTheDocument();

    const full = open('Full');
    expect(labels(full.details)).toEqual([
      m['admin.ai_integrations.field_client_id'](),
      m['admin.ai_integrations.field_redirects'](),
      m['admin.ai_integrations.field_scopes'](),
      m['admin.ai_integrations.field_requested_by'](),
      m['admin.ai_integrations.field_last_authorized_at'](),
      m['admin.ai_integrations.field_created_at'](),
      m['admin.ai_integrations.field_revoked_by'](),
    ]);
    expect(full.inside.getByText('ページの読み書き')).toBeInTheDocument();
    expect(full.inside.getByText('Member (@member)')).toBeInTheDocument();
    expect(full.inside.getByText(new RegExp(m['admin.ai_integrations.deleted_user']({ id: 'u2' }).replace(/[()]/g, '\\$&')))).toBeInTheDocument();
    expect(full.inside.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['https://claude.ai/a', 'https://claude.ai/b']);
    expect(full.inside.getByText(m['admin.ai_integrations.last_used_help']())).toBeInTheDocument();
    expect(container.textContent).not.toContain('—');
  });

  it('marks only a revoked client and a pending one nobody is connected through', () => {
    showClients(
      client({ clientId: 'https://a.example.com/c', displayName: 'Active' }),
      client({ clientId: 'https://b.example.com/c', displayName: 'Revoked', status: 'revoked' }),
      client({ clientId: 'https://c.example.com/c', displayName: 'Unused', status: 'pending' }),
      client({ clientId: 'https://d.example.com/c', displayName: null, status: 'pending', connectionCount: 1, connectedUserCount: 1 }),
    );
    render(<AiIntegrationClientInventory />);
    const revoked = m['admin.ai_integrations.status_revoked']();
    const notConnected = m['admin.ai_integrations.status_not_connected']();
    const marks = (text: string) => {
      const { summary } = item(text);
      return [revoked, notConnected].filter((mark) => within(summary).queryByText(mark) !== null);
    };

    expect(marks('Active')).toEqual([]);
    expect(marks('Revoked')).toEqual([revoked]);
    expect(marks('Unused')).toEqual([notConnected]);
    // A pending row without a stored name is listed by its client_id, and still in use, so it carries no mark.
    expect(marks('https://d.example.com/c')).toEqual([]);
  });

  it('marks a client the policy stops, but calls a revoked one revoked', () => {
    showClients(
      client({ displayName: 'Stopped', connectionCount: 1, connectedUserCount: 1, blockedByPolicy: true }),
      client({ clientId: 'https://b.example.com/c', displayName: 'Gone', status: 'revoked', blockedByPolicy: true }),
      client({ clientId: 'https://c.example.com/c', displayName: 'Allowed' }),
    );
    render(<AiIntegrationClientInventory />);
    const blocked = m['admin.ai_integrations.status_blocked']();
    expect(item('Stopped').summary).toHaveTextContent(blocked);
    expect(item('Gone').summary).toHaveTextContent(m['admin.ai_integrations.status_revoked']());
    expect(item('Gone').summary).not.toHaveTextContent(blocked);
    expect(item('Allowed').summary).not.toHaveTextContent(blocked);
  });

  it('offers revoke and the connections only where they apply, and reports a refusal', async () => {
    showClients(
      client({ displayName: 'Live', connectionCount: 1, connectedUserCount: 1 }),
      client({ clientId: 'https://b.example.com/c', displayName: 'Gone', status: 'revoked', connectionCount: 1, connectedUserCount: 1 }),
      seeded(),
    );
    render(<AiIntegrationClientInventory />);
    const revoke = button(m['admin.ai_integrations.revoke']());
    const connections = button(m['admin.ai_integrations.show_connections']());

    const live = open('Live');
    expect(live.inside.getByRole('button', revoke)).toBeInTheDocument();
    expect(live.inside.getByRole('button', connections)).toBeInTheDocument();
    const gone = open('Gone');
    expect(gone.inside.queryByRole('button', revoke)).not.toBeInTheDocument();
    expect(gone.inside.getByRole('button', connections)).toBeInTheDocument();
    const cli = open('Crowi CLI');
    expect(cli.inside.queryByRole('button', revoke)).not.toBeInTheDocument();
    expect(cli.inside.queryByRole('button', connections)).not.toBeInTheDocument();

    fireEvent.click(live.inside.getByRole('button', revoke));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(hooks.revoke).not.toHaveBeenCalled();
    hooks.revoke.mockRejectedValueOnce(new hooks.RequestError(409, {}, 'wrong-state'));
    fireEvent.click(screen.getByRole('button', button(m['admin.ai_integrations.revoke_dialog_confirm']())));
    expect(hooks.revoke).toHaveBeenCalledWith('https://chatgpt.com/oauth/client.json');
    expect(await live.inside.findByRole('alert')).toHaveTextContent(m['admin.ai_integrations.refused_wrong_state']());
  });

  it('lists who is connected through a client, in words, without the resource URL or scope names', () => {
    showClients(client({ connectionCount: 1, connectedUserCount: 1 }));
    hooks.connections.mockReturnValue({
      data: {
        connections: [
          {
            user: { id: 'u2', name: 'Member', username: 'member' },
            resource: 'https://wiki.example.com/api/mcp',
            scopes: ['pages:read', 'pages:write'],
            authorizedAt: '2026-01-01T00:00:00.000Z',
            lastRefreshedAt: '2026-01-02T00:00:00.000Z',
            expiresAt: '2026-02-01T00:00:00.000Z',
          },
        ],
        truncated: true,
      },
      isLoading: false,
      error: null,
    });
    render(<AiIntegrationClientInventory />);

    fireEvent.click(open('ChatGPT').inside.getByRole('button', button(m['admin.ai_integrations.show_connections']())));
    const dialog = within(screen.getByRole('dialog'));
    const row = within(dialog.getByRole('listitem'));
    expect(row.getByText('Member (@member)')).toBeInTheDocument();
    expect(row.getByText('ページの読み書き')).toBeInTheDocument();
    expect(row.getByText(/^最後の利用 2026\/01\/02 .* · 2026\/01\/01 .*に接続$/)).toBeInTheDocument();
    expect(dialog.queryByText(/api\/mcp|pages:read/)).not.toBeInTheDocument();
    expect(dialog.getByText(m['admin.ai_integrations.connections_truncated']())).toBeInTheDocument();
  });
});

describe('useRevokeAdminAiIntegrationClient', () => {
  const setup = async () => {
    const { useRevokeAdminAiIntegrationClient, adminAiIntegrationKeys } =
      await vi.importActual<typeof import('@/lib/use-admin-ai-integrations')>('@/lib/use-admin-ai-integrations');
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useRevokeAdminAiIntegrationClient(), { wrapper });
    const revoke = async () => {
      await act(async () => {
        await result.current.mutateAsync('https://chatgpt.com/oauth/client.json').catch(() => undefined);
      });
    };
    return { invalidate, revoke, listKey: adminAiIntegrationKeys.clients };
  };

  it('reloads the list after a revocation and after a 409, but not after another failure', async () => {
    const { invalidate, revoke, listKey } = await setup();

    hooks.revokePost.mockResolvedValueOnce(makeApiResponse(200, { clientId: 'x', status: 'revoked' }));
    await revoke();
    expect(hooks.revokePost).toHaveBeenLastCalledWith({ json: { clientId: 'https://chatgpt.com/oauth/client.json' } });
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey: listKey });

    invalidate.mockClear();
    hooks.revokePost.mockResolvedValueOnce(makeApiResponse(409, { error: { code: 'CONFLICT', message: 'x', reason: 'wrong-state' } }));
    await revoke();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: listKey });

    invalidate.mockClear();
    hooks.revokePost.mockResolvedValueOnce(makeApiResponse(500, {}));
    await revoke();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
