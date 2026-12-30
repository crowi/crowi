import { createElement, type PropsWithChildren } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { overwriteGetLocale } from '@paraglide/runtime.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse } from '@/lib/test-utils/mocks';

/**
 * The section decides from the wiki's own OAuth metadata whether a local tool
 * can connect by approving in the browser, and from `GET /me/mcp-connection`
 * which AI services an administrator allowed.
 */
const { resolveMcpEndpoint, connectionGet } = vi.hoisted(() => ({ resolveMcpEndpoint: vi.fn(), connectionGet: vi.fn() }));

vi.mock('@/lib/resolve-mcp-endpoint', () => ({ resolveMcpEndpoint }));
vi.mock('@/lib/api-client', () => ({ apiClient: { me: { 'mcp-connection': { $get: connectionGet } } } }));

import { McpSetupSection } from './mcp-setup-section';

const ORIGIN = 'https://wiki.example.com';
const ENDPOINT = `${ORIGIN}/api/mcp`;
const RESOURCE_URL = `${ORIGIN}/.well-known/oauth-protected-resource`;
const SERVER_URL = `${ORIGIN}/.well-known/oauth-authorization-server`;

const resourceMetadata = (over: Record<string, unknown> = {}) => ({
  resource: ENDPOINT,
  authorization_servers: [ORIGIN],
  scopes_supported: ['pages:read', 'pages:write'],
  bearer_methods_supported: ['header'],
  resource_name: 'Crowi MCP',
  ...over,
});
const serverMetadata = (over: Record<string, unknown> = {}) => ({
  issuer: ORIGIN,
  authorization_endpoint: `${ORIGIN}/oauth/authorize`,
  token_endpoint: `${ORIGIN}/api/oauth/token`,
  revocation_endpoint: `${ORIGIN}/api/oauth/revoke`,
  scopes_supported: ['pages:read'],
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  ...over,
});

type Answer = { status: number; body: unknown };
const fetchMock = vi.fn();
const answerMetadata = (resource: Answer, server: Answer) =>
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    const answer = url === RESOURCE_URL ? resource : url === SERVER_URL ? server : { status: 404, body: {} };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } });
  });
const ok = (body: unknown): Answer => ({ status: 200, body });
const answerConnection = (body: { scopeCap: 'read' | 'read_write'; externalHosts: string[] }) => connectionGet.mockResolvedValue(makeApiResponse(200, body));

const renderSection = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return render(<McpSetupSection />, { wrapper: Wrapper });
};

const OAUTH_CLAUDE = `claude mcp add --transport http --client-id crowi-mcp crowi ${ENDPOINT}\nclaude mcp login crowi`;
const PAT_SUMMARY = 'アクセストークンで接続する';
const INSECURE = 'この wiki は https ではないため、ブラウザでの許可による接続を使えません。アクセストークンで接続してください。';
const UNAVAILABLE = 'この wiki では、ブラウザでの許可による接続を使えません。アクセストークンで接続してください。';
const EXTERNAL_TITLE = 'AI のサービスから接続する';

const codeTexts = () => Array.from(document.querySelectorAll('code')).map((code) => code.textContent);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  connectionGet.mockReset();
  resolveMcpEndpoint.mockReturnValue(ENDPOINT);
  overwriteGetLocale(() => 'ja');
  answerMetadata(ok(resourceMetadata()), ok(serverMetadata()));
  answerConnection({ scopeCap: 'read_write', externalHosts: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('McpSetupSection', () => {
  it('shows the OAuth commands and keeps the access token steps folded where OAuth works', async () => {
    const { container } = renderSection();

    expect(await screen.findByText('手元のツールから接続する')).toBeInTheDocument();
    expect(codeTexts()).toContain(OAUTH_CLAUDE);
    expect(fetchMock).toHaveBeenCalledWith(RESOURCE_URL, expect.objectContaining({ headers: { Accept: 'application/json' } }));

    expect(codeTexts()).toContain('claude mcp remove crowi');
    expect(container).not.toHaveTextContent('`');

    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(within(details as HTMLElement).getByText(PAT_SUMMARY)).toBeInTheDocument();
    expect(within(details as HTMLElement).getByText('1. アクセストークンを発行する')).toBeInTheDocument();
    expect(screen.queryByText(INSECURE)).not.toBeInTheDocument();
  });

  it('shows the Codex command and config with the crowi-mcp client id', async () => {
    renderSection();
    await screen.findByText('手元のツールから接続する');
    fireEvent.mouseDown(screen.getAllByRole('tab', { name: 'Codex CLI' })[0], { button: 0 });
    await waitFor(() => expect(codeTexts()).toContain(`codex mcp add crowi --url ${ENDPOINT} --oauth-client-id crowi-mcp`));
    expect(codeTexts()).toContain(`[mcp_servers.crowi]\nurl = "${ENDPOINT}"\n\n[mcp_servers.crowi.oauth]\nclient_id = "crowi-mcp"`);
  });

  it('shows the config and the sign-in command of the tools set up from a file', async () => {
    renderSection();
    await screen.findByText('手元のツールから接続する');
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Grok Build' }), { button: 0 });
    await waitFor(() => expect(codeTexts()).toContain('grok mcp login crowi'));
    expect(codeTexts()).toContain(`[mcp_servers.crowi]\nurl = "${ENDPOINT}"\n\n[mcp_servers.crowi.oauth]\nclientId = "crowi-mcp"`);

    fireEvent.mouseDown(screen.getByRole('tab', { name: 'OpenCode' }), { button: 0 });
    await waitFor(() => expect(codeTexts()).toContain('opencode mcp auth crowi'));
    const config = codeTexts().find((code) => code?.startsWith('{')) as string;
    expect(JSON.parse(config)).toEqual({ mcp: { servers: { crowi: { type: 'remote', url: ENDPOINT, oauth: { client_id: 'crowi-mcp' } } } } });
  });

  it('only checks while the metadata is pending', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    renderSection();
    expect(screen.getByText('この wiki でブラウザでの許可による接続を使えるか確認しています…')).toBeInTheDocument();
    expect(screen.queryByText(PAT_SUMMARY)).not.toBeInTheDocument();
    expect(screen.queryByText('1. アクセストークンを発行する')).not.toBeInTheDocument();
  });

  it('does not fetch metadata for a plain-http wiki and shows only the reason and the access token steps', async () => {
    resolveMcpEndpoint.mockReturnValue('http://wiki.lan:4303/api/mcp');
    answerConnection({ scopeCap: 'read_write', externalHosts: ['claude.ai'] });
    const { container } = renderSection();

    expect(screen.getByText(INSECURE)).toBeInTheDocument();
    expect(screen.getByText('1. アクセストークンを発行する')).toBeInTheDocument();
    expect(container.querySelector('details')).toBeNull();
    expect(codeTexts().some((code) => code?.includes('--client-id'))).toBe(false);
    await waitFor(() => expect(connectionGet).toHaveBeenCalled());
    expect(screen.queryByText(EXTERNAL_TITLE)).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['http on localhost', 'http://localhost:4303/api/mcp'],
    ['http on a .localhost name', 'http://crowi.localhost:4303/api/mcp'],
    ['http on 127.0.0.1', 'http://127.0.0.1:4303/api/mcp'],
    ['http on [::1]', 'http://[::1]:4303/api/mcp'],
  ])('checks the metadata for %s', async (_label, endpoint) => {
    resolveMcpEndpoint.mockReturnValue(endpoint);
    renderSection();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(INSECURE)).not.toBeInTheDocument();
  });

  it.each([
    ['the resource is another URL', ok(resourceMetadata({ resource: `${ORIGIN}/other/mcp` })), ok(serverMetadata())],
    ['the issuer differs', ok(resourceMetadata()), ok(serverMetadata({ issuer: 'https://other.example.com' }))],
    ['the resource metadata is 404', { status: 404, body: {} }, ok(serverMetadata())],
    ['the server metadata is 404', ok(resourceMetadata()), { status: 404, body: {} }],
    ['a required field is missing', ok({ resource: ENDPOINT, authorization_servers: [ORIGIN] }), ok(serverMetadata())],
  ])('treats OAuth as unavailable when %s', async (_label, resource, server) => {
    answerMetadata(resource, server);
    const { container } = renderSection();

    expect(await screen.findByText(UNAVAILABLE)).toBeInTheDocument();
    expect(screen.getByText('1. アクセストークンを発行する')).toBeInTheDocument();
    expect(container.querySelector('details')).toBeNull();
    expect(codeTexts().some((code) => code?.includes('--client-id'))).toBe(false);
  });

  it.each([
    ['ja', 'https://crowi.wiki/ja/docs/guide/mcp'],
    ['en', 'https://crowi.wiki/en/docs/guide/mcp'],
  ] as const)('links the %s documentation', async (locale, href) => {
    overwriteGetLocale(() => locale);
    renderSection();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.getByRole('link')).toHaveAttribute('href', href);
  });

  it('lists the allowed AI services by name and host, unknown hosts by host only, with the steps', async () => {
    answerConnection({ scopeCap: 'read_write', externalHosts: ['claude.ai', 'mcp-client.very-long-subdomain.example.com'] });
    renderSection();

    expect(await screen.findByText(EXTERNAL_TITLE)).toBeInTheDocument();
    const items = screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(items).toEqual(['Claude claude.ai', 'mcp-client.very-long-subdomain.example.com']);
    expect(screen.getByText(/custom connector の追加の画面に上の MCP の URL を貼り/)).toBeInTheDocument();
    expect(screen.queryByText(/管理者の承認/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('MCP の URL')).toHaveValue(ENDPOINT);
  });

  it('gives the client ID Muse asks for, and only on the row of Muse', async () => {
    answerConnection({ scopeCap: 'read_write', externalHosts: ['claude.ai', 'muse.ai'] });
    renderSection();

    await screen.findByText(EXTERNAL_TITLE);
    const [claude, muse] = screen.getAllByRole('listitem');
    expect(within(muse).getByText('crowi-muse')).toBeInTheDocument();
    expect(within(muse).getByText(/クライアント ID/)).toBeInTheDocument();
    expect(within(muse).getByRole('button', { name: 'クリップボードにコピー' })).toBeInTheDocument();
    expect(claude.textContent).toBe('Claude claude.ai');
  });

  it('shows no AI services part when none are allowed or the read fails', async () => {
    renderSection();
    await screen.findByText('手元のツールから接続する');
    expect(screen.queryByText(EXTERNAL_TITLE)).not.toBeInTheDocument();

    cleanup();
    connectionGet.mockResolvedValue(makeApiResponse(500, {}));
    renderSection();
    await screen.findByText('手元のツールから接続する');
    await waitFor(() => expect(connectionGet).toHaveBeenCalled());
    expect(screen.queryByText(EXTERNAL_TITLE)).not.toBeInTheDocument();
    expect(codeTexts()).toContain(OAUTH_CLAUDE);
  });

  it('says both local tools and AI services can only read under a read-only cap', async () => {
    answerConnection({ scopeCap: 'read', externalHosts: ['chatgpt.com'] });
    renderSection();

    expect(
      await screen.findByText('管理者が権限の上限を「読むだけ」にしているため、この接続は読むだけになります。書き込みにはアクセストークンを使ってください。'),
    ).toBeInTheDocument();
    expect(screen.getByText('管理者が権限の上限を「読むだけ」にしているため、これらのサービスからの接続は読むだけになります。')).toBeInTheDocument();
  });
});
