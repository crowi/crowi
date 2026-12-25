import type { PropsWithChildren } from 'react';
import type { AuthProvider, SyncRunResult } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse } from '@/lib/test-utils/mocks';

// The real hooks run; only the wire layer is mocked.
const { providersGet, syncRunPost, longFetch } = vi.hoisted(() => ({ providersGet: vi.fn(), syncRunPost: vi.fn(), longFetch: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { admin: { auth: { providers: { $get: providersGet, ':name': { 'sync-runs': { $post: syncRunPost } } } } } },
  apiFetchWithTimeout: () => longFetch,
}));

import { AuthProviderToolsSection } from './auth-provider-tools';

const PLUGIN = '@crowi/plugin-synth';

function makeProvider(overrides: Partial<AuthProvider> = {}): AuthProvider {
  return {
    name: 'synth',
    plugin: PLUGIN,
    kind: 'oauth2',
    buttonLabel: 'Sign in with Synth',
    configured: true,
    syncsExternalRoles: true,
    directory: 'configured',
    enabled: true,
    linkedUsers: 0,
    usersWithoutOtherSignIn: 0,
    usersNeedingSetup: 0,
    ...overrides,
  };
}

function makeResult(overrides: Partial<SyncRunResult> = {}): SyncRunResult {
  return {
    runId: 'run-1',
    counts: { reconciled: 5, changed: 2, unchanged: 3, failed: 1, notReached: 0 },
    deltas: { applied: 4, pending: 0, refused: 0, notSettled: 0, notStarted: 0 },
    departed: [],
    departedTruncated: false,
    next: null,
    stoppedBy: null,
    ...overrides,
  };
}

let client: QueryClient;

function renderSection(providers: AuthProvider[]) {
  providersGet.mockResolvedValue(makeApiResponse(200, { items: providers }));
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return render(<AuthProviderToolsSection pluginName={PLUGIN} />, { wrapper });
}

async function confirmSync() {
  fireEvent.click(await screen.findByRole('button', { name: '今すぐ同期' }));
  fireEvent.click(await screen.findByRole('button', { name: '同期する' }));
}

const countOf = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;

beforeEach(() => {
  providersGet.mockReset();
  syncRunPost.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});

afterEach(cleanup);

describe('AuthProviderToolsSection (AC-22)', () => {
  it('renders nothing for a plugin that registers no provider', async () => {
    const { container } = renderSection([makeProvider({ plugin: '@crowi/plugin-other' })]);

    await waitFor(() => expect(providersGet).toHaveBeenCalled());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows only the bot token hint when the directory is not configured', async () => {
    renderSection([makeProvider({ directory: 'unconfigured' })]);

    expect(await screen.findByText(/bot token を設定すると/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '今すぐ同期' })).not.toBeInTheDocument();
  });

  it.each([
    ['has no directory', { directory: 'absent' as const, syncsExternalRoles: true }],
    ['does not sync roles', { directory: 'configured' as const, syncsExternalRoles: false }],
  ])('offers no sync for a provider that %s', async (_name, overrides) => {
    renderSection([makeProvider(overrides)]);

    expect(await screen.findByText('サインインのプロバイダ: synth')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '今すぐ同期' })).not.toBeInTheDocument();
  });

  it('sends only after the confirmation, from the beginning, and shows the counts', async () => {
    syncRunPost.mockResolvedValue(makeApiResponse(200, makeResult()));
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    renderSection([makeProvider()]);

    fireEvent.click(await screen.findByRole('button', { name: '今すぐ同期' }));
    const status = screen.getByRole('status', { hidden: true });
    expect(status).toBeEmptyDOMElement();
    expect(screen.getByText(/アカウントの停止とセッションの終了は行いません/)).toBeInTheDocument();
    expect(syncRunPost).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '同期する' }));

    expect(await screen.findByText('全員の同期が終わりました')).toBeInTheDocument();
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('全員の同期が終わりました');
    expect(syncRunPost).toHaveBeenCalledWith({ param: { name: 'synth' }, json: {} }, { fetch: longFetch });
    expect(countOf('同期できた')).toBe('5');
    expect(countOf('所属が変わった')).toBe('2');
    expect(countOf('変わらなかった')).toBe('3');
    expect(countOf('失敗')).toBe('1');
    expect(countOf('回れなかった')).toBe('0');
    expect(countOf('適用')).toBe('4');
    expect(screen.queryByRole('button', { name: '続きから同期' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'アクセス管理を開く' })).not.toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'roles'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'access', 'audit'] });
  });

  it('lists the departed users with a link into user management', async () => {
    syncRunPost.mockResolvedValue(
      makeApiResponse(
        200,
        makeResult({
          departed: [
            { userId: 'u1', username: 'alice', name: 'Alice A', status: 2, reason: 'left' },
            { userId: 'u2', username: 'bob', name: 'Bob B', status: 2, reason: 'required-role-missing' },
          ],
          departedTruncated: true,
        }),
      ),
    );
    renderSection([makeProvider()]);
    await confirmSync();

    expect(await screen.findByRole('link', { name: 'alice' })).toHaveAttribute('href', '/admin/users?q=alice');
    expect(screen.getByRole('link', { name: 'bob' })).toHaveAttribute('href', '/admin/users?q=bob');
    expect(screen.getByText('Alice A')).toBeInTheDocument();
    expect(screen.getByText('サーバーを抜けた')).toBeInTheDocument();
    expect(screen.getByText('必須ロールがない')).toBeInTheDocument();
    expect(screen.getByText(/一覧は途中までです/)).toBeInTheDocument();
  });

  it('marks only the departed users who are already suspended', async () => {
    syncRunPost.mockResolvedValue(
      makeApiResponse(
        200,
        makeResult({
          departed: [
            { userId: 'u1', username: 'alice', name: 'Alice A', status: 3, reason: 'left' },
            { userId: 'u2', username: 'bob', name: 'Bob B', status: 2, reason: 'left' },
          ],
        }),
      ),
    );
    renderSection([makeProvider()]);
    await confirmSync();

    const row = async (name: string) => (await screen.findByRole('link', { name })).closest('li');
    expect(await row('alice')).toHaveTextContent('停止中');
    expect(await row('bob')).not.toHaveTextContent('停止中');
  });

  it.each([
    ['refused', { refused: 1 }],
    ['unsettled', { notSettled: 1 }],
  ])('points at access administration when a change was %s', async (_name, delta) => {
    syncRunPost.mockResolvedValue(makeApiResponse(200, makeResult({ deltas: { applied: 0, pending: 0, refused: 0, notSettled: 0, notStarted: 0, ...delta } })));
    renderSection([makeProvider()]);
    await confirmSync();

    expect(await screen.findByRole('link', { name: 'アクセス管理を開く' })).toHaveAttribute('href', '/admin/access');
  });

  it('asks to run again from the beginning when changes were not started', async () => {
    syncRunPost.mockResolvedValue(makeApiResponse(200, makeResult({ deltas: { applied: 0, pending: 0, refused: 0, notSettled: 0, notStarted: 2 } })));
    renderSection([makeProvider()]);
    await confirmSync();

    expect(await screen.findByText(/先頭から実行してください/)).toBeInTheDocument();
  });

  it.each([
    ['after the last user reached', '0123456789abcdef01234567', { after: '0123456789abcdef01234567' }],
    ['from the beginning when nobody was reached', '', {}],
  ])('continues %s', async (_name, next, body) => {
    syncRunPost.mockResolvedValueOnce(makeApiResponse(200, makeResult({ next, stoppedBy: 'rate-limited' })));
    syncRunPost.mockResolvedValueOnce(makeApiResponse(200, makeResult({ runId: 'run-2' })));
    renderSection([makeProvider()]);
    await confirmSync();

    expect(await screen.findByText(/利用制限 \(rate limit\) で止まりました/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '続きから同期' }));

    expect(await screen.findByText('全員の同期が終わりました')).toBeInTheDocument();
    expect(syncRunPost).toHaveBeenLastCalledWith({ param: { name: 'synth' }, json: body }, { fetch: longFetch });
  });

  it('adds a continuation to what the runs before it found, and a run from the beginning starts over', async () => {
    const departed = (userId: string, status = 2) => ({ userId, username: userId, name: userId, status, reason: 'left' as const });
    const first = makeResult({
      counts: { reconciled: 5, changed: 2, unchanged: 3, failed: 1, notReached: 7 },
      deltas: { applied: 4, pending: 1, refused: 1, notSettled: 1, notStarted: 1 },
      departed: [departed('u1'), departed('u2')],
      departedTruncated: true,
      next: '0123456789abcdef01234567',
      stoppedBy: 'deadline',
    });
    const second = makeResult({
      runId: 'run-2',
      counts: { reconciled: 6, changed: 1, unchanged: 5, failed: 1, notReached: 0 },
      deltas: { applied: 2, pending: 0, refused: 0, notSettled: 0, notStarted: 0 },
      departed: [departed('u2', 3), departed('u3')],
    });
    syncRunPost.mockResolvedValueOnce(makeApiResponse(200, first)).mockResolvedValueOnce(makeApiResponse(200, second));
    renderSection([makeProvider()]);
    await confirmSync();
    fireEvent.click(await screen.findByRole('button', { name: '続きから同期' }));

    expect(await screen.findByText('全員の同期が終わりました')).toBeInTheDocument();
    expect(['同期できた', '所属が変わった', '変わらなかった', '失敗', '回れなかった'].map(countOf)).toEqual(['11', '3', '8', '2', '0']);
    expect(['適用', '反映待ち', '拒否', '未確定', '未開始'].map(countOf)).toEqual(['6', '1', '1', '1', '1']);
    expect(screen.getAllByRole('link', { name: /^u\d$/ }).map((link) => link.textContent)).toEqual(['u1', 'u2', 'u3']);
    expect(screen.getByRole('link', { name: 'u2' }).closest('li')).toHaveTextContent('停止中');
    expect(screen.getByText(/一覧は途中までです/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '続きから同期' })).not.toBeInTheDocument();

    syncRunPost.mockResolvedValueOnce(makeApiResponse(200, makeResult()));
    await confirmSync();
    await waitFor(() => expect(countOf('同期できた')).toBe('5'));
    expect(screen.queryByRole('link', { name: 'u1' })).not.toBeInTheDocument();
  });

  it('keeps the way to continue when the continuation is refused, and says why', async () => {
    syncRunPost.mockResolvedValueOnce(makeApiResponse(200, makeResult({ next: '', stoppedBy: 'deadline' })));
    syncRunPost.mockResolvedValueOnce(
      makeApiResponse(409, { error: { code: 'EXTERNAL_DIRECTORY_UNAVAILABLE', message: 'no', details: { reason: 'rate-limited' } } }),
    );
    renderSection([makeProvider()]);
    await confirmSync();

    fireEvent.click(await screen.findByRole('button', { name: '続きから同期' }));

    expect(await screen.findByText(/何も変更していません。 \(プロバイダの利用制限に達しました\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '続きから同期' })).toBeEnabled();
  });
});
