import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type PropsWithChildren } from 'react';
import { nextNavigationMockModule } from '@/lib/test-utils/mocks';

/**
 * feature-restricted-grant-share-banner Phase 1 — `IdRedirector` now
 * resolves id URLs through `useClaimPageLinkAccess` (POST
 * /pages/link-access, grant-on-first-access) instead of the plain
 * read-only `usePage({ page_id })`. These tests pin the same
 * loading/notGranted/notFound/redirect branches the old `usePage`-backed
 * component had, plus the new 429 → isError → ErrorAlert path.
 */

const { push, replace, back } = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));
vi.mock('next/navigation', () => nextNavigationMockModule({ push, replace, back }));

const { skipRouteFocusFor } = vi.hoisted(() => ({ skipRouteFocusFor: vi.fn() }));
vi.mock('@/lib/use-route-focus', () => ({ skipRouteFocusFor }));

const { claimLinkAccess, readPage } = vi.hoisted(() => ({ claimLinkAccess: vi.fn(), readPage: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { pages: { 'link-access': { $post: claimLinkAccess }, $get: readPage } },
}));

const { markLinkShareLanding } = vi.hoisted(() => ({ markLinkShareLanding: vi.fn() }));
vi.mock('@/lib/link-share-landing', () => ({ markLinkShareLanding }));

import { IdRedirector } from './id-redirector';

const KEY = 'k'.repeat(22);

function renderWithClient(pageId: string, accessKey: string | null = KEY) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  window.history.replaceState(null, '', accessKey ? `/${pageId}?access=${accessKey}&tab=1` : `/${pageId}`);
  return render(<IdRedirector pageId={pageId} accessKey={accessKey} />, { wrapper });
}

beforeEach(() => {
  claimLinkAccess.mockReset();
  readPage.mockReset().mockResolvedValue({ status: 404, json: async () => ({}) });
  push.mockReset();
  replace.mockReset();
  back.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('IdRedirector — resolves via useClaimPageLinkAccess', () => {
  it('renders a loading spinner while the claim is in flight', async () => {
    claimLinkAccess.mockReturnValue(new Promise(() => {}));

    renderWithClient('p1');

    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('replaces to the canonical path once the claim resolves', async () => {
    claimLinkAccess.mockResolvedValue({
      status: 200,
      json: async () => ({ page: { _id: 'p1', path: '/shared/example', grant: 2 }, granted: true }),
    });

    renderWithClient('p1');

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/shared/example'));
  });

  it('tells the route focus to sit out the redirect before making it', async () => {
    // The replace is part of arriving at the id URL; the shell must not treat
    // it as a navigation and pull focus onto the page before any input.
    claimLinkAccess.mockResolvedValue({
      status: 200,
      json: async () => ({ page: { _id: 'p1', path: '/shared/example', grant: 2 }, granted: true }),
    });

    renderWithClient('p1');

    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(skipRouteFocusFor).toHaveBeenCalledWith('/shared/example');
    expect(skipRouteFocusFor.mock.invocationCallOrder[0]).toBeLessThan(replace.mock.invocationCallOrder[0]);
  });

  it('shows that the page cannot be viewed when the claim resolves as not granted (403)', async () => {
    claimLinkAccess.mockResolvedValue({ status: 403, json: async () => ({}) });

    renderWithClient('p1');

    // baseLocale (ja) message text — see messages/ja.json "page.read_forbidden_title".
    await waitFor(() => expect(screen.getByText('このページを閲覧する権限がありません')).toBeInTheDocument());
    expect(readPage).not.toHaveBeenCalled();
  });

  it('tells a shared link that no longer works apart from a page the caller may not view', async () => {
    claimLinkAccess.mockResolvedValue({ status: 403, json: async () => ({ error: { code: 'PAGE_LINK_SHARE_UNAVAILABLE', message: 'x' } }) });

    renderWithClient('p1');

    // baseLocale (ja) message text — see messages/ja.json "page.share.link_unavailable_*".
    await waitFor(() => expect(screen.getByText('この共有リンクは使えなくなりました')).toBeInTheDocument());
    expect(screen.getByText('ページの管理者に、もう一度共有してもらってください。')).toBeInTheDocument();
    expect(screen.queryByText('このページを閲覧する権限がありません')).toBeNull();
    expect(readPage).not.toHaveBeenCalled();
  });

  it('shows that the page cannot be viewed when the claim hides it but the page read answers 403', async () => {
    claimLinkAccess.mockResolvedValue({ status: 404, json: async () => ({}) });
    readPage.mockResolvedValue({ status: 403, json: async () => ({}) });

    renderWithClient('p1');

    await waitFor(() => expect(screen.getByText('このページを閲覧する権限がありません')).toBeInTheDocument());
    expect(readPage).toHaveBeenCalledWith({ query: { path: undefined, page_id: 'p1', revision_id: undefined } });
    expect(screen.queryByText('ページが見つかりません')).toBeNull();
  });

  it('renders NotFoundCard when the claim and the page read both resolve as not found (404)', async () => {
    claimLinkAccess.mockResolvedValue({ status: 404, json: async () => ({}) });

    renderWithClient('p1');

    // baseLocale (ja) message text — see messages/ja.json "page.not_found_title".
    await waitFor(() => expect(screen.getByText('ページが見つかりません')).toBeInTheDocument());
  });

  it('renders ErrorAlert when the claim is rate limited (429)', async () => {
    claimLinkAccess.mockResolvedValue({
      status: 429,
      json: async () => ({ error: 'rate_limited', message: 'slow down', retryAfterSeconds: 30 }),
    });

    renderWithClient('p1');

    // baseLocale (ja) message text — see messages/ja.json "page.id_redirector_failed".
    await waitFor(() => expect(screen.getByText(/ページの検索に失敗しました/)).toBeInTheDocument());
  });

  it('claims only with access and strips it after a non-401 answer', async () => {
    readPage.mockResolvedValue({ status: 200, json: async () => ({ page: { _id: 'p1', path: '/plain/example', grant: 2 } }) });
    const plain = renderWithClient('p1', null);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/plain/example'));
    expect(claimLinkAccess).not.toHaveBeenCalled();
    plain.unmount();

    claimLinkAccess.mockResolvedValue({ status: 403, json: async () => ({}) });
    renderWithClient('p1');
    await waitFor(() => expect(window.location.search).toBe('?tab=1'));
    expect(claimLinkAccess).toHaveBeenCalledWith({ json: { page_id: 'p1', access: KEY } });
  });

  it('reads the page without claiming when access is not shaped like a key', async () => {
    readPage.mockResolvedValue({ status: 200, json: async () => ({ page: { _id: 'p1', path: '/plain/example', grant: 2 } }) });

    renderWithClient('p1', KEY.slice(0, 10));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/plain/example'));
    expect(claimLinkAccess).not.toHaveBeenCalled();
  });

  it('keeps access in the URL on 401 so the login round trip returns with it', async () => {
    claimLinkAccess.mockResolvedValue({ status: 401, json: async () => ({}) });

    renderWithClient('p1');

    await waitFor(() => expect(screen.getByText(/ページの検索に失敗しました/)).toBeInTheDocument());
    expect(window.location.search).toBe(`?access=${KEY}&tab=1`);
  });

  it('marks the claimed page as arrived through a share link, before redirecting to it', async () => {
    claimLinkAccess.mockResolvedValue({ status: 200, json: async () => ({ page: { _id: 'p1', path: '/shared/example', grant: 2 }, granted: true }) });

    renderWithClient('p1');

    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(markLinkShareLanding).toHaveBeenCalledWith('p1');
    expect(markLinkShareLanding.mock.invocationCallOrder[0]).toBeLessThan(replace.mock.invocationCallOrder[0]);
  });

  it('marks nothing for a portal, which no page view takes the mark from', async () => {
    claimLinkAccess.mockResolvedValue({ status: 200, json: async () => ({ page: { _id: 'p1', path: '/shared/portal/', grant: 2 }, granted: true }) });

    renderWithClient('p1');

    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(markLinkShareLanding).not.toHaveBeenCalled();
  });

  it('marks nothing without a key, or when the claim is refused', async () => {
    readPage.mockResolvedValue({ status: 200, json: async () => ({ page: { _id: 'p1', path: '/plain/example', grant: 2 } }) });
    const plain = renderWithClient('p1', null);
    await waitFor(() => expect(replace).toHaveBeenCalled());
    plain.unmount();

    claimLinkAccess.mockResolvedValue({ status: 403, json: async () => ({}) });
    renderWithClient('p1');
    await waitFor(() => expect(screen.getByText('このページを閲覧する権限がありません')).toBeInTheDocument());

    expect(markLinkShareLanding).not.toHaveBeenCalled();
  });
});
