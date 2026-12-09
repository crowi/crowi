import type { AiIntegrationClient } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  clients: vi.fn(),
  connections: vi.fn(),
  add: vi.fn(),
  approve: vi.fn(),
  revoke: vi.fn(),
  addPending: { value: false },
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
  useAddAdminAiIntegrationClient: () => ({ mutateAsync: hooks.add, isPending: hooks.addPending.value }),
  useApproveAdminAiIntegrationClient: () => ({ mutateAsync: hooks.approve, isPending: false }),
  useRevokeAdminAiIntegrationClient: () => ({ mutateAsync: hooks.revoke, isPending: false }),
}));

import { AiIntegrationClientInventory } from './client-inventory';

const HOSTILE_NAME = '<img src=x onerror=alert(1)>';

const client = (over: Partial<AiIntegrationClient>): AiIntegrationClient => ({
  clientId: 'https://chatgpt.com/oauth/client.json',
  source: 'cimd',
  status: 'active',
  displayName: 'ChatGPT',
  metadataHost: 'chatgpt.com',
  currentMetadataName: null,
  redirectUris: ['https://chatgpt.com/cb'],
  publishedRedirectUris: ['https://chatgpt.com/cb'],
  metadataFetchedAt: '2026-01-01T00:00:00.000Z',
  allowedScopes: ['pages:read'],
  requestedBy: null,
  addedBy: null,
  approvedBy: { id: 'u1', name: 'Admin', username: 'admin' },
  revokedBy: null,
  approvedAt: '2026-01-02T00:00:00.000Z',
  revokedAt: null,
  lastAuthorizedAt: null,
  lastUsedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  connectionCount: 0,
  connectedUserCount: 0,
  ...over,
});

const showClients = (...clients: AiIntegrationClient[]) =>
  hooks.clients.mockReturnValue({ data: { clients, truncated: false }, isLoading: false, error: null });
const card = (name: string) => within(screen.getByRole('article', { name }));
const button = (name: string) => ({ name });

beforeEach(() => {
  vi.clearAllMocks();
  hooks.addPending.value = false;
  hooks.approve.mockResolvedValue({});
  hooks.revoke.mockResolvedValue({});
});
afterEach(cleanup);

describe('AiIntegrationClientInventory', () => {
  it('renders remote names as text and offers actions by state', async () => {
    const unapproved = { displayName: null, redirectUris: [], approvedBy: null, approvedAt: null, status: 'pending' as const };
    showClients(
      client({ clientId: 'https://a.example.com/c', displayName: HOSTILE_NAME }),
      client({
        clientId: 'https://b.example.com/c',
        displayName: 'Reapproval',
        currentMetadataName: 'Renamed',
        status: 'pending',
        publishedRedirectUris: ['https://chatgpt.com/cb', 'https://chatgpt.com/added'],
      }),
      client({ clientId: 'https://c.example.com/c', ...unapproved, currentMetadataName: 'Fresh' }),
      client({ clientId: 'https://d.example.com/c', ...unapproved, publishedRedirectUris: null }),
      client({ clientId: 'https://e.example.com/c', displayName: 'Gone', status: 'revoked' }),
      client({ clientId: 'crowi-cli', displayName: 'Crowi CLI', source: 'seeded', metadataHost: null, publishedRedirectUris: null }),
    );
    const { container } = render(<AiIntegrationClientInventory />);
    const approve = button(m['admin.ai_integrations.approve']());
    const revoke = button(m['admin.ai_integrations.revoke']());

    expect(screen.getByRole('heading', { name: HOSTILE_NAME })).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(card(HOSTILE_NAME).queryByText(m['admin.ai_integrations.field_current_name']())).not.toBeInTheDocument();
    expect(card(HOSTILE_NAME).queryByRole('button', approve)).not.toBeInTheDocument();
    expect(card(HOSTILE_NAME).getByRole('button', revoke)).toBeInTheDocument();
    expect(card(HOSTILE_NAME).queryByRole('button', button(m['admin.ai_integrations.show_connections']()))).not.toBeInTheDocument();

    const reapproval = card('Reapproval');
    expect(reapproval.getByRole('button', revoke)).toBeInTheDocument();
    expect(reapproval.getByText(m['admin.ai_integrations.redirects_changed']())).toBeInTheDocument();
    expect(reapproval.getByText('Renamed')).toBeInTheDocument();
    const newBadges = reapproval.getAllByText(m['admin.ai_integrations.new_badge']());
    expect(newBadges).toHaveLength(1);
    expect(newBadges[0].closest('li')).toHaveTextContent('https://chatgpt.com/added');
    fireEvent.click(reapproval.getByRole('button', approve));
    expect(hooks.approve).toHaveBeenLastCalledWith({
      clientId: 'https://b.example.com/c',
      publishedRedirectUris: ['https://chatgpt.com/cb', 'https://chatgpt.com/added'],
      metadataName: 'Renamed',
    });

    expect(card('Fresh').getByText(m['admin.ai_integrations.unapproved_badge']())).toBeInTheDocument();
    expect(card('Fresh').queryByText(m['admin.ai_integrations.new_badge']())).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'https://d.example.com/c' })).toBeInTheDocument();
    for (const name of ['Gone', 'Crowi CLI']) {
      expect(card(name).queryByRole('button', approve)).not.toBeInTheDocument();
      expect(card(name).queryByRole('button', revoke)).not.toBeInTheDocument();
    }

    hooks.approve.mockRejectedValueOnce(new hooks.RequestError(409, {}, 'metadata-changed'));
    fireEvent.click(card('Fresh').getByRole('button', approve));
    expect(await card('Fresh').findByRole('alert')).toHaveTextContent(m['admin.ai_integrations.refused_metadata_changed']());

    fireEvent.click(card(HOSTILE_NAME).getByRole('button', revoke));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(hooks.revoke).not.toHaveBeenCalled();
    hooks.revoke.mockRejectedValueOnce(new hooks.RequestError(409, {}, 'wrong-state'));
    fireEvent.click(screen.getByRole('button', button(m['admin.ai_integrations.revoke_dialog_confirm']())));
    expect(hooks.revoke).toHaveBeenCalledWith('https://a.example.com/c');
    expect(await card(HOSTILE_NAME).findByRole('alert')).toHaveTextContent(m['admin.ai_integrations.refused_wrong_state']());
  });

  it('sends the approved name when the published name is unchanged', () => {
    showClients(client({ status: 'pending' }));
    render(<AiIntegrationClientInventory />);
    fireEvent.click(screen.getByRole('button', button(m['admin.ai_integrations.approve']())));
    expect(hooks.approve).toHaveBeenCalledWith(expect.objectContaining({ metadataName: 'ChatGPT' }));
  });

  it('reports add-by-URL outcomes and shows connections in a table', async () => {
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
    const view = render(<AiIntegrationClientInventory />);
    const input = () => screen.getByRole('textbox', { name: m['admin.ai_integrations.add_label']() });
    const submit = () => screen.getByRole('button', button(m['admin.ai_integrations.add_submit']()));
    const send = () => {
      fireEvent.change(input(), { target: { value: 'https://claude.ai/oauth/client.json' } });
      fireEvent.click(submit());
    };
    const seen = new Set<string>();
    const expectMessage = async (role: 'status' | 'alert', message: string) => {
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.getByRole(role)).toHaveTextContent(message);
      seen.add(message);
    };

    for (const [outcome, message] of [
      ['added', m['admin.ai_integrations.add_added']()],
      ['approved', m['admin.ai_integrations.add_approved']()],
      ['updated', m['admin.ai_integrations.add_updated']()],
    ]) {
      hooks.add.mockResolvedValueOnce({ outcome });
      send();
      await expectMessage('status', message);
    }

    const failures: Array<[number, string | null, string]> = [
      [400, null, m['admin.ai_integrations.add_invalid_url']()],
      [409, 'seeded', m['admin.ai_integrations.refused_seeded']()],
      [409, 'revoked', m['admin.ai_integrations.refused_revoked']()],
      [409, 'disabled', m['admin.ai_integrations.refused_disabled']()],
      [409, 'host-not-allowed', m['admin.ai_integrations.refused_host_not_allowed']()],
      [409, 'invalid-document', m['admin.ai_integrations.refused_invalid_document']()],
      [409, 'unusable-record', m['admin.ai_integrations.refused_unusable_record']()],
      [503, null, m['admin.ai_integrations.add_unavailable']()],
    ];
    for (const [status, reason, message] of failures) {
      hooks.add.mockRejectedValueOnce(new hooks.RequestError(status, {}, reason));
      send();
      await expectMessage('alert', message);
    }
    expect(seen.size).toBe(3 + failures.length);

    hooks.addPending.value = true;
    view.rerender(<AiIntegrationClientInventory />);
    fireEvent.change(input(), { target: { value: 'https://claude.ai/oauth/client.json' } });
    expect(submit()).toBeDisabled();

    fireEvent.click(screen.getByRole('button', button(m['admin.ai_integrations.show_connections']())));
    const dialog = within(screen.getByRole('dialog'));
    const table = within(dialog.getByRole('table', { name: m['admin.ai_integrations.connections_caption']() }));
    expect(table.getAllByRole('columnheader')).toHaveLength(6);
    expect(table.getByText('Member (@member)')).toBeInTheDocument();
    expect(table.getByText('https://wiki.example.com/api/mcp')).toBeInTheDocument();
    expect(table.getByText('pages:read pages:write')).toBeInTheDocument();
    expect(dialog.getByRole('region', { name: m['admin.ai_integrations.connections_caption']() })).toHaveAttribute('tabindex', '0');
    expect(dialog.getByText(m['admin.ai_integrations.connections_truncated']())).toBeInTheDocument();
  });
});
