import { createElement, StrictMode, type PropsWithChildren } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse, nextNavigationMockModule } from '@/lib/test-utils/mocks';

/**
 * The authorize page renders only what `POST /oauth/authorize/context` answers.
 * A `trusted` client (`crowi-ios`) never renders `ConsentCard` — not even on an
 * auto-approve failure — and reaches the redirect automatically, while
 * `crowi-cli` keeps the manual card (RFC-0016 §4.4/§14, RFC-0022 §10.4).
 */
const { searchParamsGet, searchParamsGetAll, contextPost, authorizePost, denyPost } = vi.hoisted(() => ({
  searchParamsGet: vi.fn(),
  searchParamsGetAll: vi.fn(),
  contextPost: vi.fn(),
  authorizePost: vi.fn(),
  denyPost: vi.fn(),
}));

vi.mock('next/navigation', () => nextNavigationMockModule({ push: vi.fn(), searchParamsGet, searchParamsGetAll }));
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    oauth: {
      authorize: { $post: authorizePost, context: { $post: contextPost }, deny: { $post: denyPost } },
    },
  },
}));

import OAuthAuthorizePage from './page';

const BASE_PARAMS: Record<string, string> = {
  redirect_uri: 'http://127.0.0.1:51234/callback',
  scope: 'pages:read',
  code_challenge: 'challenge-value',
  code_challenge_method: 'S256',
};

const setParams = (overrides: Record<string, string | string[]>) => {
  const params: Record<string, string | string[]> = { ...BASE_PARAMS, ...overrides };
  const all = (key: string) => {
    const value = params[key];
    return value === undefined ? [] : Array.isArray(value) ? value : [value];
  };
  searchParamsGet.mockImplementation((key: string) => all(key)[0] ?? null);
  searchParamsGetAll.mockImplementation(all);
};

const renderPage = (wrapper: 'plain' | 'strict' = 'plain') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: PropsWithChildren) =>
    wrapper === 'strict'
      ? createElement(StrictMode, null, createElement(QueryClientProvider, { client }, children))
      : createElement(QueryClientProvider, { client }, children);
  return render(<OAuthAuthorizePage />, { wrapper: Wrapper });
};

const INCLUDE = { init: { credentials: 'include' } };
const INVALID = 'この認可リクエストは無効、または情報が不足しています。';
const FAILED = '許可に失敗しました。もう一度お試しください。';
const EXPIRED = 'この画面は使えなくなりました。接続を始めたアプリからやり直してください。';

const contextBody = (
  overrides: { client?: Record<string, unknown>; context?: string; scopes?: string[]; scopeChoice?: unknown } & Record<string, unknown> = {},
) => ({
  context: 'handle-1',
  expiresAt: '2030-01-01T00:00:00.000Z',
  redirectTarget: 'http://127.0.0.1:51234',
  resource: null,
  account: { name: 'Taro', username: 'taro' },
  scopes: ['pages:read'],
  scopeChoice: null,
  ...overrides,
  client: { clientId: 'crowi-cli', name: 'Crowi CLI', metadataHost: null, external: false, trusted: false, ...overrides.client },
});
const answerContext = (overrides: Parameters<typeof contextBody>[0] = {}) => contextPost.mockResolvedValue(makeApiResponse(200, contextBody(overrides)));
const IOS = { client: { clientId: 'crowi-ios', name: 'Crowi for iOS', trusted: true } };
const EXTERNAL = {
  client: { clientId: 'https://claude.ai/client.json', name: 'Claude', metadataHost: 'claude.ai', external: true },
  redirectTarget: 'https://claude.ai',
  resource: 'https://wiki.example.com/api/mcp',
  scopes: ['pages:read', 'pages:write'],
  scopeChoice: { options: ['read', 'read_write'], preselect: 'read_write' },
};

const approveButton = () => screen.queryByRole('button', { name: '許可する' });
const retryButton = () => screen.queryByRole('button', { name: '再試行' });

/**
 * `window.location.href = ...` is how the authorize page navigates on
 * success/denial (it must support non-http(s) custom schemes like
 * `crowi-ios://callback`, which `next/navigation`'s router can't). jsdom
 * does not implement real navigation — assigning `href` is a silent no-op
 * (a suppressed "Not implemented: navigation" jsdomError, see
 * vitest.setup.ts) and the property never reflects the new value — so
 * assertions on the redirect target replace `window.location` with a
 * minimal object that records every assignment instead.
 */
const originalLocation = window.location;
let hrefAssignments: string[];

beforeEach(() => {
  searchParamsGet.mockReset();
  searchParamsGetAll.mockReset();
  contextPost.mockReset();
  authorizePost.mockReset();
  denyPost.mockReset();
  hrefAssignments = [];
  // @ts-expect-error jsdom's window.location can be deleted/replaced for tests.
  delete window.location;
  // @ts-expect-error partial Location mock — only `href` is exercised by this page.
  window.location = {
    ...originalLocation,
    get href() {
      return originalLocation.href;
    },
    set href(value: string) {
      hrefAssignments.push(value);
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  // @ts-expect-error restore the real Location.
  window.location = originalLocation;
});

describe('OAuth authorize page — trusted client skip-consent', () => {
  const iosParams = () => setParams({ client_id: 'crowi-ios', redirect_uri: 'crowi-ios://callback' });

  it('auto-approves a trusted client (crowi-ios) without ever rendering ConsentCard, and navigates to the returned redirect', async () => {
    iosParams();
    answerContext(IOS);
    authorizePost.mockResolvedValue(makeApiResponse(200, { redirectUri: 'crowi-ios://callback?code=abc123' }));

    renderPage();

    // Never renders ConsentCard, not even while the context is still pending.
    expect(approveButton()).not.toBeInTheDocument();

    await waitFor(() => expect(authorizePost).toHaveBeenCalledTimes(1));
    expect(authorizePost).toHaveBeenCalledWith({ json: { context: 'handle-1' } }, INCLUDE);
    expect(approveButton()).not.toBeInTheDocument();
    await waitFor(() => expect(hrefAssignments).toEqual(['crowi-ios://callback?code=abc123']));
  });

  it('creates one context and approves exactly once under React StrictMode double-invoked effects', async () => {
    iosParams();
    answerContext(IOS);
    authorizePost.mockResolvedValue(makeApiResponse(200, { redirectUri: 'crowi-ios://callback?code=abc123' }));

    renderPage('strict');

    await waitFor(() => expect(hrefAssignments).toEqual(['crowi-ios://callback?code=abc123']));
    expect(contextPost).toHaveBeenCalledTimes(1);
    expect(authorizePost).toHaveBeenCalledTimes(1);
  });

  it('shows a retry alert (never ConsentCard) when the auto-approve fails, and retrying creates a new context first', async () => {
    iosParams();
    contextPost.mockResolvedValueOnce(makeApiResponse(200, contextBody(IOS)));
    contextPost.mockResolvedValueOnce(makeApiResponse(200, contextBody({ ...IOS, context: 'handle-2' })));
    authorizePost.mockResolvedValueOnce(makeApiResponse(500, {}));

    renderPage();

    await waitFor(() => expect(retryButton()).toBeInTheDocument());
    expect(approveButton()).not.toBeInTheDocument();

    authorizePost.mockResolvedValueOnce(makeApiResponse(200, { redirectUri: 'crowi-ios://callback?code=abc123' }));
    fireEvent.click(retryButton() as HTMLElement);

    await waitFor(() => expect(hrefAssignments).toEqual(['crowi-ios://callback?code=abc123']));
    expect(contextPost).toHaveBeenCalledTimes(2);
    expect(authorizePost).toHaveBeenLastCalledWith({ json: { context: 'handle-2' } }, INCLUDE);
    expect(authorizePost).toHaveBeenCalledTimes(2);
    expect(approveButton()).not.toBeInTheDocument();
  });

  it('still renders ConsentCard for a trusted client when an explicit permission scope is requested', async () => {
    setParams({ client_id: 'crowi-ios', redirect_uri: 'crowi-ios://callback', scope: 'pages:read roles:read' });
    answerContext({ ...IOS, scopes: ['pages:read', 'roles:read'] });

    renderPage();

    await waitFor(() => expect(approveButton()).toBeInTheDocument());
    expect(authorizePost).not.toHaveBeenCalled();
  });

  it('renders ConsentCard unchanged for a non-trusted client (crowi-cli)', async () => {
    setParams({ client_id: 'crowi-cli' });
    answerContext();

    renderPage();

    await waitFor(() => expect(approveButton()).toBeInTheDocument());
    expect(screen.getByText('pages:read')).toBeInTheDocument();
    expect(authorizePost).not.toHaveBeenCalled();
  });
});

describe('OAuth authorize page — context outcomes', () => {
  it.each([
    ['unauthorized_client', 400, { error: 'unauthorized_client' }, '管理者の承認を待っています'],
    ['invalid_client', 400, { error: 'invalid_client' }, 'このクライアントは使えません'],
    ['unavailable', 503, { error: 'temporarily_unavailable' }, '時間をおいてやり直してください'],
    ['another 400', 400, { error: 'invalid_scope' }, INVALID],
    ['a server error', 500, {}, FAILED],
  ] as const)('renders each context outcome without navigating to the raw redirect: %s', async (_label, status, body, text) => {
    setParams({ client_id: 'https://claude.ai/client.json', redirect_uri: 'https://evil.example/cb' });
    contextPost.mockResolvedValue(makeApiResponse(status, body));

    renderPage('strict');

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(contextPost).toHaveBeenCalledTimes(1);
    expect(hrefAssignments).toEqual([]);
  });

  it('shows error_failed when the context request itself throws', async () => {
    setParams({ client_id: 'crowi-cli' });
    contextPost.mockRejectedValue(new Error('network'));

    renderPage();

    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders the external consent card and waits for the user, sending the chosen scope', async () => {
    setParams({ client_id: 'https://claude.ai/client.json', redirect_uri: 'https://claude.ai/cb', scope: '' });
    answerContext(EXTERNAL);
    authorizePost.mockResolvedValue(makeApiResponse(200, { redirectUri: 'https://claude.ai/cb?code=c' }));

    renderPage('strict');

    expect(await screen.findByText('外部のアプリ')).toBeInTheDocument();
    expect(authorizePost).not.toHaveBeenCalled();
    expect(contextPost).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('radio', { name: '読むだけ' }));
    fireEvent.click(approveButton() as HTMLElement);

    await waitFor(() => expect(hrefAssignments).toEqual(['https://claude.ai/cb?code=c']));
    expect(authorizePost).toHaveBeenCalledWith({ json: { context: 'handle-1', scope: 'pages:read' } }, INCLUDE);
  });

  it('renders the choice card for a local MCP client (crowi-mcp) that is not external, sending the chosen scope', async () => {
    setParams({ client_id: 'crowi-mcp', redirect_uri: 'http://localhost:51234/callback', scope: 'pages:read pages:write' });
    answerContext({
      client: { clientId: 'crowi-mcp', name: 'MCP client (Claude Code, Codex, etc.)', metadataHost: null, external: false, trusted: false },
      redirectTarget: 'http://localhost:51234',
      resource: 'https://wiki.example.com/api/mcp',
      scopes: ['pages:read', 'pages:write'],
      scopeChoice: { options: ['read', 'read_write'], preselect: 'read_write' },
    });
    authorizePost.mockResolvedValue(makeApiResponse(200, { redirectUri: 'http://localhost:51234/callback?code=c' }));

    renderPage();

    expect(await screen.findByText('手元のアプリ')).toBeInTheDocument();
    expect(screen.queryByText('外部のアプリ')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '読み書き' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: '読むだけ' }));
    fireEvent.click(approveButton() as HTMLElement);

    await waitFor(() => expect(hrefAssignments).toEqual(['http://localhost:51234/callback?code=c']));
    expect(authorizePost).toHaveBeenCalledWith({ json: { context: 'handle-1', scope: 'pages:read' } }, INCLUDE);
  });
});

describe('OAuth authorize page — context request', () => {
  const MCP = 'https://wiki.example.com/api/mcp';
  const request = {
    client_id: 'crowi-cli',
    redirect_uri: 'http://127.0.0.1:51234/callback',
    scope: 'pages:read',
    code_challenge: 'challenge-value',
    code_challenge_method: 'S256',
  };

  it('passes a single resource and the state through to the context', async () => {
    setParams({ client_id: 'crowi-cli', resource: MCP, state: 's1' });
    answerContext();
    renderPage();
    await waitFor(() => expect(approveButton()).toBeInTheDocument());
    expect(contextPost).toHaveBeenCalledWith({ json: { ...request, state: 's1', resource: MCP } }, INCLUDE);
  });

  it('omits resource and state when the URL has none', async () => {
    setParams({ client_id: 'crowi-cli' });
    answerContext();
    renderPage();
    await waitFor(() => expect(approveButton()).toBeInTheDocument());
    expect(contextPost).toHaveBeenCalledWith({ json: request }, INCLUDE);
  });

  it('treats repeated resource values as an invalid request and never posts', async () => {
    setParams({ client_id: 'crowi-cli', resource: [MCP, MCP] });
    renderPage();
    expect(await screen.findByText(INVALID)).toBeInTheDocument();
    expect(contextPost).not.toHaveBeenCalled();
  });
});

describe('OAuth authorize page — approve and deny', () => {
  const cancelButton = () => screen.getByRole('button', { name: 'キャンセル' });

  const renderConsent = async () => {
    setParams({ client_id: 'crowi-cli', state: 's1' });
    answerContext();
    renderPage();
    await waitFor(() => expect(approveButton()).toBeInTheDocument());
  };

  it('approves and denies by context handle with credentials', async () => {
    await renderConsent();
    authorizePost.mockResolvedValue(makeApiResponse(200, { redirectUri: 'http://127.0.0.1:51234/callback?code=c' }));
    fireEvent.click(approveButton() as HTMLElement);
    await waitFor(() => expect(hrefAssignments).toEqual(['http://127.0.0.1:51234/callback?code=c']));
    expect(authorizePost).toHaveBeenCalledWith({ json: { context: 'handle-1' } }, INCLUDE);

    denyPost.mockResolvedValue(makeApiResponse(200, { redirectUri: 'http://127.0.0.1:51234/callback?error=access_denied' }));
    await waitFor(() => expect(cancelButton()).toBeEnabled());
    fireEvent.click(cancelButton());
    await waitFor(() => expect(hrefAssignments).toContain('http://127.0.0.1:51234/callback?error=access_denied'));
    expect(denyPost).toHaveBeenCalledWith({ json: { context: 'handle-1' } }, INCLUDE);
  });

  it.each([
    ['approve', authorizePost, '許可する'],
    ['deny', denyPost, 'キャンセル'],
  ] as const)('asks to start over and disables the buttons when %s finds the context unusable', async (_label, post, button) => {
    await renderConsent();
    post.mockResolvedValue(makeApiResponse(400, { error: 'invalid_request' }));

    fireEvent.click(screen.getByRole('button', { name: button }));

    expect(await screen.findByText(EXPIRED)).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
    expect(cancelButton()).toBeDisabled();
    expect(hrefAssignments).toEqual([]);
  });

  it('shows error_invalid_request on another 400 and does not navigate', async () => {
    await renderConsent();
    denyPost.mockResolvedValue(makeApiResponse(400, { error: 'invalid_client' }));
    fireEvent.click(cancelButton());
    expect(await screen.findByText(INVALID)).toBeInTheDocument();
    expect(hrefAssignments).toEqual([]);
  });

  it('shows error_failed and does not navigate on a 500', async () => {
    await renderConsent();
    denyPost.mockResolvedValue(makeApiResponse(500, {}));
    fireEvent.click(cancelButton());
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(hrefAssignments).toEqual([]);
  });

  it('shows error_failed and does not navigate when the request throws', async () => {
    await renderConsent();
    denyPost.mockRejectedValue(new Error('network'));
    fireEvent.click(cancelButton());
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(hrefAssignments).toEqual([]);
  });
});
