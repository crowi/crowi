import type { AiIntegrationPolicy } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mutateAsync, RequestError } = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  RequestError: class extends Error {
    constructor(
      readonly status: number,
      readonly fieldErrors: Record<string, string[]> = {},
    ) {
      super('refused');
    }
  },
}));
vi.mock('@/lib/use-admin-ai-integrations', () => ({
  AiIntegrationRequestError: RequestError,
  useUpdateAdminAiIntegrationPolicy: () => ({ mutateAsync, isPending: false }),
}));

import { AiIntegrationEndpoints } from './integration-endpoints';
import { AiIntegrationPolicyForm } from './policy-form';

const POLICY: AiIntegrationPolicy = { enabled: false, allowedHosts: [], scopeCap: 'read_write' };

const hosts = () => screen.getByRole('textbox', { name: m['admin.ai_integrations.hosts_label']() });
const save = () => fireEvent.click(screen.getByRole('button', { name: m['admin.common.submit']() }));

beforeEach(() => {
  Element.prototype.scrollIntoView ??= vi.fn();
  Element.prototype.hasPointerCapture ??= vi.fn(() => false);
  Element.prototype.releasePointerCapture ??= vi.fn();
  mutateAsync.mockReset();
  mutateAsync.mockImplementation(async (policy: AiIntegrationPolicy) => ({ policy, endpoints: null }));
});
afterEach(cleanup);

describe('AiIntegrationPolicyForm', () => {
  it('sends the whole policy and announces server field errors', async () => {
    render(<AiIntegrationPolicyForm policy={POLICY} />);
    fireEvent.change(hosts(), { target: { value: '  chatgpt.com \r\n\n claude.ai\n   \n' } });
    expect(hosts()).not.toHaveAttribute('aria-invalid');

    fireEvent.keyDown(screen.getByRole('combobox', { name: m['admin.ai_integrations.scope_cap_label']() }), { key: 'ArrowDown' });
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      m['admin.ai_integrations.scope_cap_read'](),
      m['admin.ai_integrations.scope_cap_read_write'](),
    ]);
    fireEvent.keyDown(screen.getByRole('option', { name: m['admin.ai_integrations.scope_cap_read']() }), { key: 'Enter' });

    save();
    expect(mutateAsync).toHaveBeenCalledWith({ enabled: false, allowedHosts: ['chatgpt.com', 'claude.ai'], scopeCap: 'read' });
    expect(await screen.findByRole('status')).toHaveTextContent(m['admin.ai_integrations.saved']());

    mutateAsync.mockRejectedValueOnce(new RequestError(400, { allowedHosts: ['invalid'] }));
    fireEvent.change(hosts(), { target: { value: '*.example.com' } });
    expect(hosts()).not.toHaveAttribute('aria-invalid');
    const describedBefore = hosts().getAttribute('aria-describedby');
    save();

    const message = await screen.findByText(m['admin.ai_integrations.error_allowed_hosts']());
    expect(hosts()).toHaveAttribute('aria-invalid', 'true');
    expect(describedBefore?.split(' ')).not.toContain(message.id);
    expect(hosts().getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
    await waitFor(() => expect(hosts()).toHaveFocus());
    expect(screen.getByRole('alert')).toHaveTextContent(m['admin.common.field_errors_summary']());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    mutateAsync.mockRejectedValueOnce(new RequestError(500));
    save();
    expect(await screen.findByText(m['admin.ai_integrations.save_failed']())).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(m['admin.ai_integrations.save_failed']());
  });

  it('adds a known service host once, keeps what was typed, and saves nothing by itself', () => {
    render(<AiIntegrationPolicyForm policy={{ ...POLICY, allowedHosts: ['claude.ai'] }} />);
    const preset = (name: string) => screen.getByRole('button', { name });
    const add = (service: string) => m['admin.ai_integrations.host_preset_add']({ service });
    const added = (service: string) => m['admin.ai_integrations.host_preset_added']({ service });

    expect(preset(added('Claude'))).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(preset(added('Claude')));
    expect(hosts()).toHaveValue('claude.ai');

    fireEvent.change(hosts(), { target: { value: 'claude.ai\nai.example.com\n' } });
    fireEvent.click(preset(add('ChatGPT')));
    fireEvent.click(preset(add('Muse')));
    expect(hosts()).toHaveValue('claude.ai\nai.example.com\nchatgpt.com\nmuse.ai');
    expect(preset(added('ChatGPT'))).toHaveAttribute('aria-disabled', 'true');
    expect(mutateAsync).not.toHaveBeenCalled();

    fireEvent.change(hosts(), { target: { value: '' } });
    fireEvent.click(preset(add('Muse')));
    expect(hosts()).toHaveValue('muse.ai');
    save();
    expect(mutateAsync).toHaveBeenCalledWith({ enabled: false, allowedHosts: ['muse.ai'], scopeCap: 'read_write' });
  });

  it('explains that an allowed host is the only admission and which hosts not to allow', () => {
    render(<AiIntegrationPolicyForm policy={POLICY} />);
    const help = document.getElementById('ai-integrations-hosts-help');
    expect(help).toHaveTextContent(
      'ここにある host のサービスは、利用者が同意すれば接続できます。host 名は完全一致で照合し、下位ドメインは含みません。誰でもファイルを公開できる host は許可しないでください。',
    );
    expect(hosts().getAttribute('aria-describedby')?.split(' ')).toContain('ai-integrations-hosts-help');
  });

  it('warns instead of showing URLs when the endpoints cannot be built', () => {
    const { container } = render(<AiIntegrationEndpoints endpoints={null} />);
    expect(screen.getByRole('alert')).toHaveTextContent(m['admin.ai_integrations.endpoints_unavailable']());
    expect(container.querySelector('code')).toBeNull();
  });
});
