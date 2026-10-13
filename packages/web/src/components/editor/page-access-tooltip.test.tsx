import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ summary: vi.fn(), policy: vi.fn() }));

vi.mock('@/lib/api-client', () => ({
  apiClient: { pages: { ':pageId': { access: { summary: { $get: api.summary }, policy: { $get: api.policy } } } } },
}));

import { AccessEntryTooltip, PageAccessTooltip } from './page-access-tooltip';

const respond = (status: number, body: unknown) => Promise.resolve({ status, json: async () => body });
const id = (c: string) => c.repeat(24);
const EVERYONE = id('e');
const PAGE = id('9');

const summary = (overrides: Record<string, unknown> = {}) => ({
  authorityMode: 'model',
  effectiveLevel: 'manage',
  canManage: true,
  policyState: 'inherited',
  inheritedFrom: { kind: 'page', path: '/hr/' },
  linkClaimantEnabled: false,
  ownPolicyAllowed: true,
  ...overrides,
});
const policy = (bindings: unknown[], roleNames: Record<string, string> = {}) => ({
  view: 'reader',
  policyState: 'inherited',
  policyId: id('a'),
  headRevision: id('b'),
  authorizationEpoch: 1,
  bindings,
  everyoneRoleId: EVERYONE,
  roleNames,
  userNames: {},
});

const renderWithClient = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

const hover = () =>
  act(() => {
    fireEvent.pointerMove(screen.getByRole('button', { name: 'icon' }), { pointerType: 'mouse' });
  });

const trigger = (
  <button type="button" aria-label="icon">
    icon
  </button>
);

beforeEach(() => {
  api.summary.mockReset();
  api.policy.mockReset();
});
afterEach(cleanup);

describe('PageAccessTooltip', () => {
  it('reads nothing until the tooltip first opens', () => {
    renderWithClient(<PageAccessTooltip pageId={PAGE}>{trigger}</PageAccessTooltip>);
    expect(api.summary).not.toHaveBeenCalled();
    expect(api.policy).not.toHaveBeenCalled();
  });

  it('shows the caller level, the source and who holds which level on hover', async () => {
    api.summary.mockReturnValue(respond(200, summary()));
    api.policy.mockReturnValue(
      respond(
        200,
        policy(
          [
            { principalType: 'role', principalId: id('3'), level: 'manage' },
            { principalType: 'linkClaimant', principalId: id('4'), level: 'read' },
          ],
          { [id('3')]: 'founders' },
        ),
      ),
    );
    renderWithClient(<PageAccessTooltip pageId={PAGE}>{trigger}</PageAccessTooltip>);
    hover();

    const tooltip = await screen.findByRole('tooltip');
    expect(await screen.findByText('ロール founders: 管理', {}, { container: tooltip })).toBeTruthy();
    expect(tooltip).toHaveTextContent('アクセス権限');
    expect(tooltip).toHaveTextContent('あなたの権限: 管理');
    expect(tooltip).toHaveTextContent('継承元: /hr/');
    expect(tooltip).toHaveTextContent('全員 (everyone): なし');
    expect(tooltip).toHaveTextContent('リンクを知っている人: 閲覧');
    expect(api.summary).toHaveBeenCalledTimes(1);
    expect(api.policy).toHaveBeenCalledTimes(1);
  });

  it('names a Page with its own settings', async () => {
    api.summary.mockReturnValue(respond(200, summary({ policyState: 'explicit', inheritedFrom: null, effectiveLevel: 'read' })));
    api.policy.mockReturnValue(respond(200, policy([{ principalType: 'role', principalId: EVERYONE, level: 'read' }])));
    renderWithClient(<PageAccessTooltip pageId={PAGE}>{trigger}</PageAccessTooltip>);
    hover();

    const tooltip = await screen.findByRole('tooltip');
    expect(await screen.findByText('全員 (everyone): 閲覧', {}, { container: tooltip })).toBeTruthy();
    expect(tooltip).toHaveTextContent('あなたの権限: 閲覧');
    expect(tooltip).toHaveTextContent('このページ専用の設定');
  });

  it('counts the bindings beyond four instead of listing them', async () => {
    const roles = ['1', '2', '3', '4', '5', '6'].map((c) => ({ principalType: 'role', principalId: id(c), level: 'edit' }));
    api.summary.mockReturnValue(respond(200, summary({ inheritedFrom: { kind: 'root', path: null } })));
    api.policy.mockReturnValue(respond(200, policy(roles, Object.fromEntries(roles.map((row, i) => [row.principalId, `team${i}`])))));
    renderWithClient(<PageAccessTooltip pageId={PAGE}>{trigger}</PageAccessTooltip>);
    hover();

    const tooltip = await screen.findByRole('tooltip');
    // Everyone (left out, so at none) and six Roles: four lines shown, three counted.
    expect(await screen.findByText('ほか 3 件', {}, { container: tooltip })).toBeTruthy();
    expect(tooltip).toHaveTextContent('継承元: Wiki 全体の既定の権限');
    expect(tooltip).toHaveTextContent('ロール team2: 編集');
    expect(tooltip).not.toHaveTextContent('ロール team3: 編集');
  });

  it('falls back to the title alone when the summary cannot be read', async () => {
    api.summary.mockReturnValue(respond(500, {}));
    api.policy.mockReturnValue(respond(500, {}));
    renderWithClient(<PageAccessTooltip pageId={PAGE}>{trigger}</PageAccessTooltip>);
    hover();

    const tooltip = await screen.findByRole('tooltip');
    await vi.waitFor(() => expect(tooltip).not.toHaveTextContent('読み込んでいます'));
    expect(tooltip).toHaveTextContent(/^アクセス権限$/);
  });
});

describe('AccessEntryTooltip', () => {
  it('shows the title alone at once, reading nothing', async () => {
    renderWithClient(<AccessEntryTooltip>{trigger}</AccessEntryTooltip>);
    hover();

    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^アクセス権限$/);
    expect(api.summary).not.toHaveBeenCalled();
  });
});
