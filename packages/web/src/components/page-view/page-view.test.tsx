import type { PageWithRevision, TocEntryResponse } from '@crowi/api-contract';
import { PageGrantEnum, PageStatusEnum } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PropsWithChildren, ReactNode } from 'react';
import { createElement, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type NotifyPayload, setNotifyBackend } from '@/lib/notify';

/**
 * `PageView` composes a large tree of hooks and child components. This test
 * is only about the layout ORDER of two independently-conditioned banners
 * (`RestrictedShareBanner` vs. `PortalizeBanner`, AC6) — not their internals
 * (covered by `restricted-share-banner.test.tsx` / `portalize-dialog`'s own
 * usage). Every leaf hook and content component is stubbed so this stays a
 * pure jsdom layout test — no network, no WS, no radix dialog internals for
 * the parts we don't care about.
 */
const { usePage } = vi.hoisted(() => ({ usePage: vi.fn() }));
const { usePageChildren } = vi.hoisted(() => ({ usePageChildren: vi.fn() }));
const { useAuth } = vi.hoisted(() => ({ useAuth: vi.fn() }));
const { usePresence } = vi.hoisted(() => ({ usePresence: vi.fn() }));
const { useMarkSeenOnView } = vi.hoisted(() => ({ useMarkSeenOnView: vi.fn() }));
const { useRevertDeletedPage, useRestorePreview } = vi.hoisted(() => ({ useRevertDeletedPage: vi.fn(), useRestorePreview: vi.fn() }));
const { usePageGrantAccent } = vi.hoisted(() => ({ usePageGrantAccent: vi.fn() }));
const { routerReplace } = vi.hoisted(() => ({ routerReplace: vi.fn() }));
const { skipRouteFocusFor } = vi.hoisted(() => ({ skipRouteFocusFor: vi.fn() }));

vi.mock('@/lib/use-page', () => ({ usePage }));
vi.mock('@/lib/use-page-children', () => ({ usePageChildren }));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/use-presence', () => ({ usePresence }));
vi.mock('@/lib/use-seen', () => ({ useMarkSeenOnView }));
const { useMarkPageReadOnView } = vi.hoisted(() => ({ useMarkPageReadOnView: vi.fn() }));
vi.mock('@/lib/use-feed-read', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/use-feed-read')>()), useMarkPageReadOnView }));
vi.mock('@/lib/use-page-mutations', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
  return { ...actual, useRevertDeletedPage, useRestorePreview };
});
vi.mock('@/lib/use-page-grant-accent', () => ({ usePageGrantAccent }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: routerReplace, back: vi.fn() }) }));
vi.mock('@/lib/use-route-focus', () => ({ skipRouteFocusFor }));
const { useAppInfo, usePageAccessSummary, accessApi } = vi.hoisted(() => ({
  useAppInfo: vi.fn(),
  usePageAccessSummary: vi.fn(),
  accessApi: { put: vi.fn(), del: vi.fn(), progress: vi.fn() },
}));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo }));
vi.mock('@/lib/use-page-link-share', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-page-link-share')>()),
  usePageLinkShareKey: () => ({ data: 'k'.repeat(22) }),
}));
// The gate has its own tests (use-page-level-gate.test.ts); here it allows everything unless a case says otherwise.
const { gateDenies } = vi.hoisted(() => ({ gateDenies: vi.fn((_required: string) => false) }));
vi.mock('@/lib/use-page-level-gate', async () => {
  const { canEditPageBodyInWeb } = await vi.importActual<typeof import('@/lib/page-editability')>('@/lib/page-editability');
  return {
    usePageLevelGate: () => ({ denies: gateDenies }),
    useCanEditPageBodyInWeb: (_pageId: string | null, current: Parameters<typeof canEditPageBodyInWeb>[0]) =>
      canEditPageBodyInWeb(current) && !gateDenies('edit'),
  };
});
vi.mock('@/lib/use-page-access', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-page-access')>('@/lib/use-page-access');
  return { ...actual, usePageAccessSummary };
});
// The policy write a status check resends goes to these; every other route keeps the real client.
vi.mock('@/lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-client')>('@/lib/api-client');
  const pages = new Proxy(actual.apiClient.pages, {
    get: (target, prop) =>
      prop === ':pageId'
        ? { access: { policy: { $put: accessApi.put, $delete: accessApi.del } } }
        : prop === 'access-operations'
          ? { ':operationId': { $get: accessApi.progress } }
          : Reflect.get(target, prop),
  });
  return { ...actual, apiClient: new Proxy(actual.apiClient, { get: (target, prop) => (prop === 'pages' ? pages : Reflect.get(target, prop)) }) };
});

// Content leaves are irrelevant to render ORDER of the two banners — stub
// each with an identifiable marker (their own behaviour has its own tests).
type HeaderProps = { wide?: boolean; onEdit?: () => void; grantReadOnly?: boolean; pageQueryStatus?: { isFetching: boolean; isError: boolean } };
const { pageHeaderProps } = vi.hoisted(() => ({
  pageHeaderProps: [] as Array<{ wide?: boolean; onEdit?: () => void; grantReadOnly?: boolean; pageQueryStatus?: { isFetching: boolean; isError: boolean } }>,
}));
vi.mock('./page-header', () => ({
  PageHeader: (props: HeaderProps) => {
    pageHeaderProps.push(props);
    return createElement('div', { 'data-testid': 'page-header-stub' });
  },
}));
vi.mock('./stale-revision-banner', () => ({ StaleRevisionBanner: () => createElement('div', { 'data-testid': 'stale-revision-banner-stub' }) }));
// Reports the body as `bodyStatus` once it is mounted, standing in for the real renderer.
const { bodyStatus } = vi.hoisted(() => ({ bodyStatus: { current: 'rendered' as 'rendered' | 'empty' | 'failed' | 'missing' } }));
vi.mock('./page-content', () => ({
  PageContent: ({ onRenderStatus }: { onRenderStatus?: (status: string) => void }) => {
    useEffect(() => onRenderStatus?.(bodyStatus.current), [onRenderStatus]);
    return createElement('div', { 'data-testid': 'page-content-stub' });
  },
}));
vi.mock('./artifact-view', () => ({ ArtifactView: () => createElement('div', { 'data-testid': 'artifact-view-stub' }) }));
vi.mock('./backlink-list', () => ({ BacklinkList: () => createElement('div', { 'data-testid': 'backlink-list-stub' }) }));
vi.mock('./attachment-list', () => ({ AttachmentList: () => createElement('div', { 'data-testid': 'attachment-list-stub' }) }));
vi.mock('@/components/page-comments', async () => {
  const { CommentForm } = await vi.importActual<typeof import('@/components/page-comments/comment-form')>('@/components/page-comments/comment-form');
  return {
    PageComments: () =>
      createElement(
        'div',
        { 'data-testid': 'page-comments-stub' },
        createElement(CommentForm, { isSubmitting: false, error: null, onSubmit: () => undefined }),
      ),
  };
});

// RFC-0020 (AC-CH-1/AC-CH-2) — `PageTocColumns` owns its own geometry
// (`page-toc-columns.test.tsx`); it is stubbed JUST so `toc` / `railActions` /
// `wide` become inspectable via data attributes AND `railActions` actually
// renders — a boolean flag alone can't prove the rail-mounted copy-markdown
// button is (or isn't) in the DOM (AC-CH-2). `children` renders through
// unchanged, so every other test in this file (banner order,
// over-encoded-path recovery) is unaffected.
vi.mock('./page-toc-columns', () => ({
  PageTocColumns: ({
    toc,
    railActions,
    wide,
    children,
  }: {
    toc: TocEntryResponse[];
    activeTocId: string | null;
    railActions?: ReactNode;
    wide?: boolean;
    children: ReactNode;
  }) =>
    createElement(
      'div',
      {
        'data-testid': 'page-toc-columns-stub',
        'data-toc-length': String(toc.length),
        'data-has-rail-actions': String(railActions != null),
        'data-wide': String(wide === true),
      },
      createElement('div', { 'data-testid': 'rail-actions-slot' }, railActions ?? null),
      children,
    ),
}));

import { getPageAccessOperationStore } from '@/lib/page-access-operation-store';
import { pageKeys } from '@/lib/page-query-keys';
import { PageView } from './page-view';

function makePage(overrides: Partial<PageWithRevision> = {}): PageWithRevision {
  return {
    _id: 'page-1',
    path: '/docs/guide/example',
    grant: PageGrantEnum.RESTRICTED,
    status: undefined,
    revision: {
      _id: 'rev-1',
      path: '/docs/guide/example',
      body: '# hi',
      format: 'markdown',
      createdAt: '2026-05-01T00:00:00.000Z',
      author: { _id: 'u1', username: 'alice', name: 'Alice', email: 'a@example.com', createdAt: '2026-01-01T00:00:00.000Z' },
      contentType: 'markdown',
    },
    latestRevision: 'rev-1',
    creator: null,
    lastUpdateUser: { _id: 'u1', username: 'alice', name: 'Alice', email: 'a@example.com', createdAt: '2026-01-01T00:00:00.000Z' },
    commentCount: 0,
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-10T00:00:00.000Z',
    likerCount: 0,
    seenUsersCount: 0,
    ...overrides,
  } as PageWithRevision;
}

function renderPageView(page: PageWithRevision, usePageOverrides: { isDeleted?: boolean } = {}) {
  usePage.mockReturnValue({
    page,
    isLoading: false,
    isError: false,
    error: null,
    notFound: false,
    notGranted: false,
    redirectTo: null,
    isDeleted: false,
    refetch: vi.fn(),
    ...usePageOverrides,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return render(createElement(PageView, { path: page.path }), { wrapper });
}

beforeEach(() => {
  useAuth.mockReturnValue({ isAuthenticated: true });
  usePresence.mockReturnValue({ viewers: [], selfUserId: 'u1', status: 'connected' });
  useMarkSeenOnView.mockReturnValue(undefined);
  useRevertDeletedPage.mockReturnValue({ mutate: vi.fn(), mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, isError: false, error: null });
  useRestorePreview.mockReturnValue({ mutateAsync: vi.fn(), reset: vi.fn(), isPending: false });
  usePageGrantAccent.mockReturnValue(undefined);
  usePageChildren.mockReturnValue({ data: { children: [] } });
  useAppInfo.mockReturnValue({ data: { authorityMode: 'legacy' } });
  usePageAccessSummary.mockReturnValue({ isSuccess: false, data: undefined });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  pageHeaderProps.length = 0;
  bodyStatus.current = 'rendered';
});

describe('PageView — a link that arrived percent-encoded twice', () => {
  const REAL_PATH = '/notes/2026/09/11/report draft(v2)';
  // What one decode of `.../report%2520draft(v2)` leaves behind: the escape
  // survives as the literal characters `%20`, so the lookup misses.
  const ASKED_PATH = '/notes/2026/09/11/report%20draft(v2)';

  const missing = {
    page: null,
    isLoading: false,
    isError: false,
    error: null,
    notFound: true,
    notGranted: false,
    redirectTo: null,
    isDeleted: false,
    refetch: vi.fn(),
  };

  const renderAt = (path: string) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    return render(createElement(PageView, { path }), { wrapper });
  };

  it('sends the viewer to the page that does exist, instead of offering to create an empty one', () => {
    const real = makePage({ path: REAL_PATH, grant: PageGrantEnum.PUBLIC });
    usePage.mockImplementation((params: { path?: string }) => (params.path === REAL_PATH ? { ...missing, page: real, notFound: false } : missing));

    renderAt(ASKED_PATH);

    // `+` is the canonical URL form of a space, and the banner names where
    // the viewer came from — the same shape a renamed page redirects with.
    expect(routerReplace).toHaveBeenCalledWith(`/notes/2026/09/11/report+draft(v2)?redirectFrom=${encodeURIComponent(ASKED_PATH)}`);
    expect(screen.queryByText(m['page.not_found_title']())).toBeNull();
  });

  it('carries an explicitly requested revision through the recovery', () => {
    const real = makePage({ path: REAL_PATH, grant: PageGrantEnum.PUBLIC });
    usePage.mockImplementation((params: { path?: string }) => (params.path === REAL_PATH ? { ...missing, page: real, notFound: false } : missing));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    render(createElement(PageView, { path: ASKED_PATH, revisionId: 'rev-old' }), { wrapper });

    expect(routerReplace).toHaveBeenCalledWith(`/notes/2026/09/11/report+draft(v2)?redirectFrom=${encodeURIComponent(ASKED_PATH)}&revision_id=rev-old`);
  });

  it('tells the route focus to sit out the recovery, so the page it lands on is not ringed', () => {
    const real = makePage({ path: REAL_PATH, grant: PageGrantEnum.PUBLIC });
    usePage.mockImplementation((params: { path?: string }) => (params.path === REAL_PATH ? { ...missing, page: real, notFound: false } : missing));

    renderAt(ASKED_PATH);

    expect(skipRouteFocusFor).toHaveBeenCalledWith(REAL_PATH);
    expect(skipRouteFocusFor.mock.invocationCallOrder[0]).toBeLessThan(routerReplace.mock.invocationCallOrder[0]);
  });

  it('keeps the not-found card for the path the viewer asked for when the decoded candidate is missing too', () => {
    usePage.mockImplementation(() => missing);

    renderAt(ASKED_PATH);

    expect(routerReplace).not.toHaveBeenCalled();
    expect(screen.getByText(m['page.not_found_title']())).toBeTruthy();
  });

  it('never second-guesses a page that really is named with a percent escape', () => {
    const literal = makePage({ path: ASKED_PATH, grant: PageGrantEnum.PUBLIC });
    usePage.mockImplementation((params: { path?: string }) => (params.path === ASKED_PATH ? { ...missing, page: literal, notFound: false } : missing));

    renderAt(ASKED_PATH);

    expect(routerReplace).not.toHaveBeenCalled();
    expect(screen.queryByText(m['page.not_found_title']())).toBeNull();
  });
});

describe('PageView — a path a rename left a redirect behind on', () => {
  const ASKED_PATH = '/notes/old name';
  const MOVED_TO = '/notes/2026/09/11/report';

  describe('sends the viewer on, without the arrival ringing the page', () => {
    it('P-5 の旧URLのredirectTo遷移を既存テストで維持', () => {
      usePage.mockReturnValue({
        page: null,
        isLoading: false,
        isError: false,
        error: null,
        notFound: false,
        notGranted: false,
        redirectTo: MOVED_TO,
        isDeleted: false,
        refetch: vi.fn(),
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
      const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
      render(createElement(PageView, { path: ASKED_PATH }), { wrapper });

      expect(routerReplace).toHaveBeenCalledWith(`${MOVED_TO}?redirectFrom=${encodeURIComponent(ASKED_PATH)}`);
      expect(skipRouteFocusFor).toHaveBeenCalledWith(MOVED_TO);
      expect(skipRouteFocusFor.mock.invocationCallOrder[0]).toBeLessThan(routerReplace.mock.invocationCallOrder[0]);
    });
  });
});

describe('PageView — RestrictedShareBanner / PortalizeBanner render order (AC6)', () => {
  it('renders RestrictedShareBanner BEFORE PortalizeBanner when both are eligible at once', () => {
    // Descendants under `/docs/guide/example/...` → showPortalizeBanner true,
    // combined with a published GRANT_RESTRICTED page → showRestrictedShareBanner true.
    usePageChildren.mockReturnValue({ data: { children: [{ path: '/docs/guide/example/child', hasChildren: false }] } });
    renderPageView(makePage({ grant: PageGrantEnum.RESTRICTED, status: PageStatusEnum.PUBLISHED }));

    const shareBanner = screen.getByText(m['page.share.restricted_banner_title']());
    const portalizeButton = screen.getByRole('button', { name: m['page_list.portalize_banner_action']() });

    // `Node.DOCUMENT_POSITION_FOLLOWING` set means `portalizeButton` comes
    // AFTER `shareBanner` in document order — i.e. the share banner is above.
    const position = shareBanner.compareDocumentPosition(portalizeButton);
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders RestrictedShareBanner alone when the page has no descendants (no PortalizeBanner)', () => {
    usePageChildren.mockReturnValue({ data: { children: [] } });
    renderPageView(makePage({ grant: PageGrantEnum.RESTRICTED, status: undefined }));

    expect(screen.getByText(m['page.share.restricted_banner_title']())).toBeTruthy();
    expect(screen.queryByRole('button', { name: m['page_list.portalize_banner_action']() })).toBeNull();
  });

  it('renders PortalizeBanner alone when the page is not GRANT_RESTRICTED (no RestrictedShareBanner)', () => {
    usePageChildren.mockReturnValue({ data: { children: [{ path: '/docs/guide/example/child', hasChildren: false }] } });
    renderPageView(makePage({ grant: PageGrantEnum.PUBLIC, status: PageStatusEnum.PUBLISHED }));

    expect(screen.queryByText(m['page.share.restricted_banner_title']())).toBeNull();
    expect(screen.getByRole('button', { name: m['page_list.portalize_banner_action']() })).toBeTruthy();
  });
});

function makeArtifactRevision(overrides: Partial<PageWithRevision['revision']> = {}): PageWithRevision['revision'] {
  return {
    _id: 'rev-artifact-1',
    path: '/docs/guide/example',
    body: '<!doctype html><html><body>hi</body></html>',
    format: 'artifact',
    createdAt: '2026-05-01T00:00:00.000Z',
    contentType: 'artifact',
    ...overrides,
  };
}

describe('PageView — artifact vs Markdown body rendering (feature-html-artifact-shell AC-SH-1, AC-SH-9)', () => {
  it('renders ArtifactView (not PageContent) for a page whose displayed Revision is an artifact (AC-SH-1)', () => {
    renderPageView(makePage({ revision: makeArtifactRevision(), latestRevision: 'rev-artifact-1' }));

    expect(screen.getByTestId('artifact-view-stub')).toBeTruthy();
    expect(screen.queryByTestId('page-content-stub')).toBeNull();
  });

  it('renders PageContent (not ArtifactView) for a Markdown page (AC-SH-1)', () => {
    renderPageView(makePage());

    expect(screen.getByTestId('page-content-stub')).toBeTruthy();
    expect(screen.queryByTestId('artifact-view-stub')).toBeNull();
  });

  it('never renders ArtifactView on the deleted-page card, even for an artifact-kind Revision (AC-SH-9)', () => {
    renderPageView(makePage({ revision: makeArtifactRevision(), latestRevision: 'rev-artifact-1' }), { isDeleted: true });

    expect(screen.queryByTestId('artifact-view-stub')).toBeNull();
    expect(screen.getByTestId('page-content-stub')).toBeTruthy();
  });
});

describe('PageView — artifact chrome: layout + menu + portalize banner (RFC-0020)', () => {
  const TWO_HEADINGS = [
    { level: 1, text: 'A', anchorId: 'a' },
    { level: 1, text: 'B', anchorId: 'b' },
  ];

  // AC-CH-1 — the exact wording of `EMPTY_TOC` here proves this is NOT
  // simply "the artifact revision happens to have no toc": the artifact
  // Revision below carries a 2-entry `meta.toc`, and it is still dropped.
  it('passes an empty toc and no railActions to PageTocColumns for an artifact page, and makes the shell wide so header, body and sections all span the rail', () => {
    renderPageView(
      makePage({
        revision: makeArtifactRevision({ meta: { toc: TWO_HEADINGS } }),
        latestRevision: 'rev-artifact-1',
      }),
    );

    const columns = screen.getByTestId('page-toc-columns-stub');
    expect(columns.getAttribute('data-toc-length')).toBe('0');
    expect(columns.getAttribute('data-has-rail-actions')).toBe('false');

    // AC-CH-2 — no rail-mounted copy-markdown button node in the DOM (not
    // merely a falsy prop): the rail slot the stub renders `railActions`
    // into is empty for an artifact page.
    const railSlot = screen.getByTestId('rail-actions-slot');
    expect(railSlot.textContent).toBe('');
    expect(screen.queryByRole('button', { name: m['page.action_copy_markdown']() })).toBeNull();

    // W-1 — the shell itself is wide, so the header, the artifact and every
    // section under it share the widened column; the compact header follows.
    expect(columns.getAttribute('data-wide')).toBe('true');
    for (const id of ['page-header-stub', 'artifact-view-stub', 'backlink-list-stub', 'attachment-list-stub', 'page-comments-stub']) {
      expect(columns.contains(screen.getByTestId(id))).toBe(true);
    }
    expect(pageHeaderProps.at(-1)?.wide).toBe(true);
  });

  // AC-CH-1 (Markdown side of the same contract) / AC-CH-2 — a Markdown
  // page's toc and rail actions are unaffected by this leaf.
  it('passes the real toc and a railActions node to PageTocColumns for a Markdown page, rendering the rail copy-markdown button in a normal-width shell', () => {
    renderPageView(makePage({ revision: { ...makePage().revision, meta: { toc: TWO_HEADINGS } } }));

    const columns = screen.getByTestId('page-toc-columns-stub');
    expect(columns.getAttribute('data-toc-length')).toBe('2');
    expect(columns.getAttribute('data-has-rail-actions')).toBe('true');

    // AC-CH-2 — the actual rail-mounted copy-markdown button is present for
    // a Markdown page (this leaf must not have broken it while adding the
    // artifact branch).
    expect(screen.getByRole('button', { name: m['page.action_copy_markdown']() })).toBeTruthy();

    // AC-CH-1 — widening is exclusive to artifact pages.
    expect(columns.getAttribute('data-wide')).toBe('false');
    expect(pageHeaderProps.at(-1)?.wide).toBe(false);
  });

  // AC-CH-5 — the portalize banner is suppressed for an artifact page even
  // when every other condition that would show it holds (public,
  // published, has descendants).
  it('suppresses the portalize banner for an artifact page with descendants, but shows it for an equivalent Markdown page', () => {
    usePageChildren.mockReturnValue({ data: { children: [{ path: '/docs/guide/example/child', hasChildren: false }] } });

    renderPageView(
      makePage({
        revision: makeArtifactRevision(),
        latestRevision: 'rev-artifact-1',
        grant: PageGrantEnum.PUBLIC,
        status: PageStatusEnum.PUBLISHED,
      }),
    );
    expect(screen.queryByRole('button', { name: m['page_list.portalize_banner_action']() })).toBeNull();

    cleanup();
    usePageChildren.mockReturnValue({ data: { children: [{ path: '/docs/guide/example/child', hasChildren: false }] } });
    renderPageView(makePage({ grant: PageGrantEnum.PUBLIC, status: PageStatusEnum.PUBLISHED }));
    expect(screen.getByRole('button', { name: m['page_list.portalize_banner_action']() })).toBeTruthy();
  });
});

describe('PageView — restoring a trashed page under page-level permissions (RFC-0026 M) — AC-12', () => {
  const modelReview = {
    mode: 'model' as const,
    sameScope: false,
    visiblePageCount: 1,
    visibleAnchorCount: 0,
    canExecute: true,
    allowedStrategies: [],
    previewToken: 'v1.restore',
    effects: [{ kind: 'restore-self' as const, visiblePageCount: 1 }],
    confirmation: { scopeEffect: { digest: 'restore-digest' } },
  };

  it('shows the review first, restores with its token and confirmation, and navigates only after the restore succeeded', async () => {
    const previewAsync = vi.fn().mockResolvedValue(modelReview);
    const revertAsync = vi.fn().mockResolvedValue(makePage({ path: '/docs/guide/example' }));
    useRestorePreview.mockReturnValue({ mutateAsync: previewAsync, reset: vi.fn(), isPending: false });
    useRevertDeletedPage.mockReturnValue({ mutateAsync: revertAsync, reset: vi.fn(), isPending: false, isError: false, error: null });
    renderPageView(makePage({ path: '/trash/docs/guide/example' }), { isDeleted: true });

    fireEvent.click(screen.getByRole('button', { name: m['page.restore']() }));
    await waitFor(() => expect(screen.getByTestId('hierarchy-review')).toBeTruthy());
    expect(revertAsync).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: m['page.hierarchy.confirm']() }));
    await waitFor(() => expect(revertAsync).toHaveBeenCalledTimes(1));
    expect(revertAsync.mock.calls[0][0]).toEqual({ page_id: 'page-1', previewToken: 'v1.restore', scopeConfirmationDigest: 'restore-digest' });
    await waitFor(() => expect(routerReplace).toHaveBeenCalled());
  });

  it('a 202 keeps the trashed page and says the restore has not finished', async () => {
    const { HierarchyPendingError } = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
    const previewAsync = vi.fn().mockResolvedValue({ ...modelReview, mode: 'legacy', previewToken: null, effects: [], confirmation: {} });
    const revertAsync = vi.fn().mockRejectedValue(new HierarchyPendingError('op-3'));
    useRestorePreview.mockReturnValue({ mutateAsync: previewAsync, reset: vi.fn(), isPending: false });
    useRevertDeletedPage.mockReturnValue({ mutateAsync: revertAsync, reset: vi.fn(), isPending: false, isError: false, error: null });
    renderPageView(makePage({ path: '/trash/docs/guide/example' }), { isDeleted: true });

    fireEvent.click(screen.getByRole('button', { name: m['page.restore']() }));
    await waitFor(() => expect(screen.getByText(m['page.hierarchy.pending']())).toBeTruthy());
    expect(routerReplace).not.toHaveBeenCalled();
    expect(screen.getByText(m['page.deleted_alert_title']())).toBeTruthy();
  });
});

const modelSummary = (linkClaimantEnabled: boolean) => ({
  authorityMode: 'model',
  effectiveLevel: 'read',
  canManage: true,
  policyState: 'inherited',
  inheritedFrom: { kind: 'root', path: null },
  linkClaimantEnabled,
  ownPolicyAllowed: true,
});
const summaryEnabledCalls = () => usePageAccessSummary.mock.calls.map((call) => (call[1] as { enabled: boolean }).enabled);

describe('U-5: model の最新 published 版の閲覧時だけ banner 用 summary を取得し、legacy・draft・過去 revision では取得しない', () => {
  it('reads the banner summary only under model authority for the latest published version, and shows the model copy from it', () => {
    useAppInfo.mockReturnValue({ data: { authorityMode: 'model' } });
    usePageAccessSummary.mockReturnValue({ isSuccess: true, data: modelSummary(true) });
    renderPageView(makePage({ grant: PageGrantEnum.PUBLIC, status: PageStatusEnum.PUBLISHED }));
    expect(summaryEnabledCalls().every(Boolean)).toBe(true);
    expect(screen.getByText(m['page.share.policy_banner_title']())).toBeTruthy();
    expect(screen.queryByText(m['page.share.restricted_banner_title']())).toBeNull();
    cleanup();

    // The policy gives the link holder nothing: no banner, whatever the legacy grant says.
    usePageAccessSummary.mockReturnValue({ isSuccess: true, data: modelSummary(false) });
    renderPageView(makePage({ grant: PageGrantEnum.RESTRICTED, status: PageStatusEnum.PUBLISHED }));
    expect(screen.queryByText(m['page.share.policy_banner_title']())).toBeNull();
    expect(screen.queryByText(m['page.share.restricted_banner_title']())).toBeNull();
  });

  it.each([
    ['legacy authority', 'legacy', {}],
    ['a draft', 'model', { status: PageStatusEnum.DRAFT }],
    ['an older revision', 'model', { latestRevision: 'rev-2' }],
    ['an unknown authority', null, {}],
  ] as const)('does not read the banner summary for %s', (_label, mode, overrides) => {
    useAppInfo.mockReturnValue({ data: mode === null ? undefined : { authorityMode: mode } });
    renderPageView(makePage({ grant: PageGrantEnum.RESTRICTED, status: PageStatusEnum.PUBLISHED, ...overrides }));
    expect(usePageAccessSummary).toHaveBeenCalled();
    expect(summaryEnabledCalls().some(Boolean)).toBe(false);
    expect(screen.queryByText(m['page.share.policy_banner_title']())).toBeNull();
  });
});

describe('Q-4: pending with marker または通信不明 → summary と Page が 404 → 同じ pageId の not-found view で再送可能。remount 時の path lookup、別 actor/pageId の非表示、payload 非表示、成功で再読', () => {
  const PATH = '/docs/guide/example';
  const BODY = {
    expectedRevision: null,
    expectedInheritedSource: { policyId: 'a'.repeat(24), headRevision: 'b'.repeat(24) },
    bindings: [{ principalType: 'user', principalId: 'secret-binding-id', level: 'manage' }],
  };
  const missing = {
    page: null,
    isLoading: false,
    isError: false,
    error: null,
    notFound: true,
    notGranted: false,
    redirectTo: null,
    isDeleted: false,
    refetch: vi.fn(),
  };

  const setup = (outcome: 'pending' | 'unknown', entry: { actorId?: string; pageId?: string; pagePath?: string } = {}) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const store = getPageAccessOperationStore(client);
    store.register({ method: 'put', body: BODY, actorId: 'u1', pageId: 'page-1', pagePath: PATH, authorityMode: 'model', key: 'held-key', ...entry });
    store.settle('held-key', outcome === 'pending' ? { kind: 'pending', operationId: 'op' } : { kind: 'unknown' });
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    return { client, store, wrapper };
  };

  beforeEach(() => {
    useAuth.mockReturnValue({ isAuthenticated: true, user: { id: 'u1' } });
    usePage.mockImplementation(() => missing);
  });

  it.each([
    'pending',
    'unknown',
  ] as const)('%s: offers the status check on the not-found view after a remount, without the payload, and re-reads on success', async (outcome) => {
    const { client, store, wrapper } = setup(outcome);
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    render(createElement(PageView, { path: PATH }), { wrapper });
    expect(screen.getByText(m['page.not_found_title']())).toBeTruthy();
    expect(screen.getByTestId('page-access-held-operation')).toBeTruthy();
    expect(document.body.textContent).not.toContain('secret-binding-id');

    accessApi.put.mockResolvedValueOnce({
      status: 200,
      json: async () => ({ operationId: 'op', outcome: 'applied', action: 'put', policyId: 'p', policyRevision: 'r' }),
    });
    fireEvent.click(screen.getByRole('button', { name: m['edit.page_access.held_recheck']() }));
    await waitFor(() => expect(store.get('held-key')).toBeUndefined());
    expect(accessApi.put.mock.calls[0][0]).toEqual({
      param: { pageId: 'page-1' },
      header: { 'idempotency-key': 'held-key', prefer: 'respond-async' },
      json: BODY,
    });
    expect(invalidate.mock.calls.some((call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(pageKeys.all))).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('page-access-held-operation')).toBeNull());
  });

  it('shows the count of a change remembered from before a reload on the not-found view of its Page', async () => {
    window.localStorage.setItem(
      'crowi.pageAccess.runningOperations',
      JSON.stringify([{ actorId: 'u1', pageId: 'page-9', pagePath: PATH, operationId: 'op-9' }]),
    );
    accessApi.progress.mockResolvedValue({
      status: 200,
      json: async () => ({ operationId: 'op-9', state: 'running', stage: 'releasing', done: 3, total: 7, code: null }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(createElement(PageView, { path: PATH }), {
      wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    });
    await waitFor(() => expect(screen.getByTestId('page-access-held-operation')).toHaveTextContent(m['edit.page_access.held_progress']({ done: 3, total: 7 })));
    window.localStorage.clear();
  });

  const remember = () => {
    const raw = JSON.stringify([{ actorId: 'u1', pageId: 'page-9', pagePath: PATH, operationId: 'op-9' }]);
    window.localStorage.setItem('crowi.pageAccess.runningOperations', raw);
    accessApi.progress.mockResolvedValue({
      status: 200,
      json: async () => ({ operationId: 'op-9', state: 'running', stage: 'releasing', done: 3, total: 7, code: null }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(createElement(PageView, { path: PATH }), {
      wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    });
    return { client, raw };
  };

  it('says a change is being applied, not that the Page does not exist, while one runs for this path', () => {
    remember();
    expect(screen.getByText(m['page.access_change_title']())).toBeTruthy();
    expect(screen.getByText(m['page.access_change_description']())).toBeTruthy();
    expect(screen.queryByText(m['page.not_found_description']())).toBeNull();
    expect(screen.queryByText(m['page.not_found_body']())).toBeNull();
    expect(screen.queryByRole('button', { name: m['page.create_page']() })).toBeNull();
    window.localStorage.clear();
  });

  it('reads the Page again when another tab removes the record of the change', () => {
    const { client, raw } = remember();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    act(() => {
      window.localStorage.removeItem('crowi.pageAccess.runningOperations');
      window.dispatchEvent(new StorageEvent('storage', { key: 'crowi.pageAccess.runningOperations', oldValue: raw, newValue: null }));
    });
    expect(invalidate.mock.calls.some((call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(pageKeys.all))).toBe(true);
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
  });

  it('keeps the Page it knew at this route even when the request names another path', () => {
    const { wrapper } = setup('pending', { pagePath: '/somewhere/else' });
    usePage.mockImplementation(() => ({ ...missing, page: makePage({ _id: 'page-1', path: PATH }), notFound: false }));
    const view = render(createElement(PageView, { path: PATH }), { wrapper });
    usePage.mockImplementation(() => missing);
    view.rerender(createElement(PageView, { path: PATH }));
    expect(screen.getByTestId('page-access-held-operation')).toBeTruthy();
  });

  it('shows nothing of another actor or another Page', () => {
    const other = setup('pending', { actorId: 'someone-else' });
    render(createElement(PageView, { path: PATH }), { wrapper: other.wrapper });
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
    cleanup();
    const elsewhere = setup('pending', { pagePath: '/another/page', pageId: 'page-2' });
    render(createElement(PageView, { path: PATH }), { wrapper: elsewhere.wrapper });
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
  });
});

describe('PageView — body edit entry points (artifact-edit-guard, AC-01)', () => {
  const draftWith = (revision: PageWithRevision['revision']) =>
    makePage({ status: PageStatusEnum.DRAFT, grant: PageGrantEnum.PUBLIC, revision, latestRevision: revision._id });
  const editLabel = () => m['page.action_edit']();

  it('offers the header callback for a current Markdown page and withholds it for a current artifact page', () => {
    renderPageView(makePage());
    expect(typeof pageHeaderProps.at(-1)?.onEdit).toBe('function');

    cleanup();
    pageHeaderProps.length = 0;
    renderPageView(makePage({ revision: makeArtifactRevision(), latestRevision: 'rev-artifact-1' }));
    expect(pageHeaderProps.at(-1)?.onEdit).toBeUndefined();
  });

  it('offers no edit entry to a viewer below edit on the page', () => {
    gateDenies.mockImplementation((required) => required === 'edit');
    renderPageView(makePage());
    expect(pageHeaderProps.at(-1)?.onEdit).toBeUndefined();
    gateDenies.mockImplementation(() => false);
  });

  it('treats a revision stored without contentType as Markdown', () => {
    const legacy = { ...makePage().revision, contentType: undefined } as unknown as PageWithRevision['revision'];
    renderPageView(makePage({ revision: legacy }));
    expect(typeof pageHeaderProps.at(-1)?.onEdit).toBe('function');
  });

  it('draft notice: the edit button is shown for a Markdown draft and absent for an artifact draft, while the notice stays', () => {
    renderPageView(draftWith(makePage().revision));
    expect(screen.getByRole('button', { name: editLabel() })).toBeTruthy();

    cleanup();
    renderPageView(draftWith(makeArtifactRevision()));
    expect(screen.queryByRole('button', { name: editLabel() })).toBeNull();
    expect(screen.getByText(m['page.draft_notice_title']())).toBeTruthy();
  });

  describe('a past-revision view', () => {
    // The viewed `revision` is a past version (rev-old); the page's CURRENT revision is fetched by id.
    const past = (kind: 'markdown' | 'artifact') =>
      makePage({ revision: { ...makePage().revision, _id: 'rev-old', contentType: kind }, latestRevision: 'rev-now' });
    const currentWith = (revision: PageWithRevision['revision']) => makePage({ revision, latestRevision: revision._id });

    const renderPast = (viewed: PageWithRevision, current: { page: PageWithRevision | null; isLoading: boolean }) => {
      usePage.mockImplementation((params: { path?: string; page_id?: string }) => ({
        page: params.page_id ? current.page : viewed,
        isLoading: params.page_id ? current.isLoading : false,
        isError: false,
        error: null,
        notFound: false,
        notGranted: false,
        redirectTo: null,
        isDeleted: false,
        refetch: vi.fn(),
      }));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
      const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
      return render(createElement(PageView, { path: viewed.path, revisionId: 'rev-old' }), { wrapper });
    };

    it('judges by the current revision, not the viewed one: an old Markdown version of a now-artifact page has no edit entry', () => {
      renderPast(past('markdown'), { page: currentWith(makeArtifactRevision()), isLoading: false });
      expect(pageHeaderProps.at(-1)?.onEdit).toBeUndefined();
    });

    it('offers it when the current revision is Markdown', () => {
      renderPast(past('markdown'), { page: currentWith({ ...makePage().revision, _id: 'rev-now' }), isLoading: false });
      expect(typeof pageHeaderProps.at(-1)?.onEdit).toBe('function');
    });

    it('offers nothing until the current revision has loaded', () => {
      renderPast(past('markdown'), { page: null, isLoading: true });
      expect(pageHeaderProps.at(-1)?.onEdit).toBeUndefined();
      expect(usePage).toHaveBeenCalledWith({ page_id: 'page-1' });
    });

    it('does not fetch the current revision for a normal (non-stale) view', () => {
      renderPageView(makePage());
      expect(usePage).not.toHaveBeenCalledWith({ page_id: 'page-1' });
    });
  });
});

describe('PageView — visibility chip inputs on the header', () => {
  const state = (page: PageWithRevision, overrides: Record<string, unknown> = {}) => ({
    page,
    isLoading: false,
    isError: false,
    isFetching: false,
    error: null,
    notFound: false,
    notGranted: false,
    redirectTo: null,
    isDeleted: false,
    refetch: vi.fn(),
    ...overrides,
  });
  const renderWith = (result: ReturnType<typeof state>) => {
    usePage.mockReturnValue(result);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    return render(createElement(PageView, { path: result.page.path }), { wrapper });
  };

  it.each([
    ['a Markdown page', () => makePage()],
    ['an artifact page', () => makePage({ revision: makeArtifactRevision(), latestRevision: 'rev-artifact-1' })],
  ])('%s: the chip is operable and the status is the path query status', (_label, build) => {
    renderWith(state(build(), { isFetching: true, isError: false }));
    expect(pageHeaderProps.at(-1)?.grantReadOnly).toBe(false);
    expect(pageHeaderProps.at(-1)?.pageQueryStatus).toEqual({ isFetching: true, isError: false });
  });

  it('a past revision view is read-only', () => {
    renderWith(state(makePage({ revision: { ...makePage().revision, _id: 'rev-old' }, latestRevision: 'rev-now' })));
    expect(pageHeaderProps.at(-1)?.grantReadOnly).toBe(true);
  });

  it('a deleted page header gets no query status', () => {
    renderWith(state(makePage({ path: '/trash/docs/guide/example' }), { isDeleted: true }));
    expect(pageHeaderProps.at(-1)?.pageQueryStatus).toBeUndefined();
  });
});

describe('PageView — recording the read', () => {
  /** What the last render asked to record, or null while it asks for nothing. */
  const recorded = () => {
    const options = useMarkPageReadOnView.mock.lastCall?.[0];
    return options?.enabled ? { pageId: options.pageId, revisionId: options.revisionId } : null;
  };

  it('records the revision on screen once its body is shown', () => {
    renderPageView(makePage());

    expect(useMarkPageReadOnView.mock.calls[0][0].enabled).toBe(false);
    expect(recorded()).toEqual({ pageId: 'page-1', revisionId: 'rev-1' });
  });

  it('records an empty body, and an artifact as soon as it has a revision', () => {
    bodyStatus.current = 'empty';
    renderPageView(makePage());
    expect(recorded()).toEqual({ pageId: 'page-1', revisionId: 'rev-1' });
    cleanup();

    const page = makePage();
    renderPageView(makePage({ revision: { ...page.revision, contentType: 'artifact' } }));
    expect(recorded()).toEqual({ pageId: 'page-1', revisionId: 'rev-1' });
  });

  it.each(['failed', 'missing'] as const)('records nothing for a %s body', (status) => {
    bodyStatus.current = status;
    renderPageView(makePage());

    expect(recorded()).toBeNull();
  });

  it.each([PageStatusEnum.DRAFT, PageStatusEnum.WIP, PageStatusEnum.DEPRECATED])('records nothing for a %s page', (status) => {
    renderPageView(makePage({ status }));

    expect(recorded()).toBeNull();
  });

  it('records nothing for a past revision, a redirect stub or a trashed page', () => {
    renderPageView(makePage({ latestRevision: 'rev-2' }));
    expect(recorded()).toBeNull();
    cleanup();

    renderPageView(makePage({ redirectTo: '/elsewhere' }));
    expect(recorded()).toBeNull();
    cleanup();

    renderPageView(makePage({ status: PageStatusEnum.DELETED }), { isDeleted: true });
    expect(recorded()).toBeNull();
  });
});

describe('the banner of a move this browser is waiting for', () => {
  const PATH = '/docs/moving';
  const RECORDS = 'crowi.pageAccess.runningOperations';
  const base = { isLoading: false, isError: false, isFetching: false, error: null, notGranted: false, redirectTo: null, isDeleted: false, refetch: vi.fn() };
  const missing = { ...base, page: null, notFound: true };
  const found = { ...base, page: makePage({ path: PATH }), notFound: false };
  const shown: NotifyPayload[] = [];

  const progress = (over: Record<string, unknown> = {}) => ({
    status: 200,
    json: async () => ({ operationId: 'op-m', state: 'running', stage: 'releasing', done: 3, total: 7, code: null, ...over }),
  });

  const mount = (record: Record<string, unknown> = {}, state: typeof missing | typeof found = missing) => {
    window.localStorage.setItem(
      RECORDS,
      JSON.stringify([{ kind: 'move', actorId: 'u1', pageId: 'page-m', pagePath: PATH, toPath: '/archive/moving', operationId: 'op-m', ...record }]),
    );
    usePage.mockImplementation(() => state);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const { rerender } = render(createElement(PageView, { path: PATH }), {
      wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    });
    return { client, rerender, invalidate: vi.spyOn(client, 'invalidateQueries') };
  };
  const reread = (client: QueryClient) => act(async () => void (await client.refetchQueries({ queryKey: ['page-access', 'operation'] })));
  const banner = () => screen.queryByTestId('page-move-progress');

  beforeEach(() => {
    window.localStorage.clear();
    shown.length = 0;
    setNotifyBackend({ show: (payload) => shown.push(payload), dismiss: () => undefined });
    useAuth.mockReturnValue({ isAuthenticated: true, user: { id: 'u1' } });
    accessApi.progress.mockReset();
    accessApi.progress.mockResolvedValue(progress());
  });
  afterEach(() => {
    setNotifyBackend(null);
    window.localStorage.clear();
  });

  it.each([
    ['the not-found view of the source', {}, missing],
    ['the Page itself', {}, found],
    ['the destination', { pagePath: '/old/place', toPath: PATH }, missing],
  ] as const)('counts the Pages on %s', async (_name, record, state) => {
    mount(record, state);
    await waitFor(() => expect(banner()).toHaveTextContent(m['edit.page_access.held_progress']({ done: 3, total: 7 })));
    expect(banner()).toHaveTextContent(m['page.hierarchy.move_running']());
  });

  it('goes once the move ends, re-reads the Pages and offers the destination', async () => {
    const { client, invalidate } = mount();
    await waitFor(() => expect(banner()).toBeTruthy());
    accessApi.progress.mockResolvedValue(progress({ state: 'applied', stage: null, done: 7 }));
    await reread(client);
    await waitFor(() => expect(banner()).toBeNull());
    expect(shown.map((payload) => [payload.message, payload.action?.label])).toEqual([[m['page.hierarchy.move_done'](), m['page.hierarchy.move_open']()]]);
    expect(invalidate.mock.calls.some((call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(pageKeys.all))).toBe(true);
    expect(window.localStorage.getItem(RECORDS)).toBeNull();
  });

  it('says a failed move left the Pages where they were', async () => {
    accessApi.progress.mockResolvedValue(progress({ state: 'failed', stage: null, code: 'CONFLICT' }));
    mount();
    await waitFor(() => expect(screen.getByTestId('page-move-failed')).toHaveTextContent(m['page.hierarchy.move_failed']()));
    expect(banner()).toBeNull();
    expect(shown).toEqual([]);
    expect(window.localStorage.getItem(RECORDS)).toBeNull();
  });

  it('shows nothing for another actor’s move, or on a Page under the moved one', () => {
    mount({ actorId: 'u2' });
    expect(banner()).toBeNull();
    cleanup();
    mount({ pagePath: '/docs', toPath: '/archive' });
    expect(banner()).toBeNull();
    expect(accessApi.progress).not.toHaveBeenCalled();
  });

  it('says the Page is moving instead of offering to create it', () => {
    mount();
    expect(screen.getByText(m['page.move_running_title']())).toBeTruthy();
    expect(screen.queryByText(m['page.not_found_body']())).toBeNull();
    expect(screen.queryByRole('button', { name: m['page.create_page']() })).toBeNull();
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
  });

  it.each([
    ['source', { pagePath: '/docs', toPath: '/archive', subtree: true }],
    ['destination', { pagePath: '/old', toPath: '/docs', subtree: true }],
    ['folder source', { pageId: '', pagePath: '/docs/', toPath: '/archive/', subtree: true }],
  ])('counts the Pages under the moved %s', async (_name, record) => {
    mount(record);
    await waitFor(() => expect(banner()).toHaveTextContent('3 / 7'));
    expect(screen.queryByRole('button', { name: m['page.create_page']() })).toBeNull();
  });

  it('does not take a path that only begins with the same letters as under it', () => {
    mount({ pagePath: '/docs/mov', toPath: '/archive', subtree: true });
    expect(banner()).toBeNull();
    expect(screen.getByRole('button', { name: m['page.create_page']() })).toBeTruthy();
  });

  it('shows nothing under a Page that moves on its own', () => {
    mount({ pagePath: '/docs', toPath: '/archive' });
    expect(banner()).toBeNull();
  });

  it('matches only / itself when the move starts or ends there', () => {
    mount({ pagePath: '/', toPath: '/archive', subtree: true });
    expect(banner()).toBeNull();
  });

  it('says it is preparing while nothing is counted yet, and keeps the waiting words', async () => {
    accessApi.progress.mockResolvedValue(progress({ stage: 'preparing', done: 0 }));
    const { client } = mount();
    await waitFor(() => expect(banner()).toHaveTextContent(m['page.hierarchy.move_preparing']()));
    expect(banner()).not.toHaveTextContent('0 / 7');
    accessApi.progress.mockResolvedValue(progress({ state: 'waiting', stage: 'preparing', done: 0 }));
    await reread(client);
    await waitFor(() => expect(banner()).toHaveTextContent(m['page.hierarchy.move_waiting']()));
  });

  describe('with a comment not yet sent', () => {
    const redirected = { ...base, page: makePage({ path: PATH, redirectTo: '/archive/moving' }), notFound: false, redirectTo: '/archive/moving' };
    const draft = () => screen.getByLabelText(m['page_comments.body_aria']()) as HTMLTextAreaElement;
    const moved = () => screen.queryByTestId('page-moved');
    const endMove = async (mounted: ReturnType<typeof mount>, next: Record<string, unknown>) => {
      usePage.mockImplementation(() => next);
      accessApi.progress.mockResolvedValue(progress({ state: 'applied', stage: null, done: 7 }));
      await reread(mounted.client);
      await waitFor(() => expect(window.localStorage.getItem(RECORDS)).toBeNull());
      mounted.rerender(createElement(PageView, { path: PATH }));
    };
    beforeEach(() => routerReplace.mockClear());

    it.each([
      ['follows a redirect', redirected],
      ['is gone', missing],
      ['cannot be read', { ...base, page: null, notFound: false, isError: true }],
    ] as const)('keeps it on screen when the path %s at the end of the move, and offers the destination', async (_name, next) => {
      const mounted = mount({}, found);
      await waitFor(() => expect(banner()).toBeTruthy());
      fireEvent.change(draft(), { target: { value: 'half written' } });
      await endMove(mounted, next);
      expect(draft().value).toBe('half written');
      expect(routerReplace).not.toHaveBeenCalled();
      expect(moved()).toHaveTextContent(m['page.hierarchy.move_done']());
      expect(screen.getByRole('link', { name: m['page.hierarchy.move_open']() }).getAttribute('href')).toBe('/archive/moving');
      // Emptying the field afterwards must not take the screen away under the reader.
      fireEvent.change(draft(), { target: { value: '' } });
      expect(routerReplace).not.toHaveBeenCalled();
    });

    it('offers the Page under the destination on a tab below the moved one', async () => {
      const mounted = mount({ pagePath: '/docs', toPath: '/archive', subtree: true }, found);
      await waitFor(() => expect(banner()).toBeTruthy());
      fireEvent.change(draft(), { target: { value: 'half written' } });
      await endMove(mounted, missing);
      expect(screen.getByRole('link', { name: m['page.hierarchy.move_open']() }).getAttribute('href')).toBe('/archive/moving');
    });

    it('does not say a failed move went through', async () => {
      const mounted = mount({}, found);
      await waitFor(() => expect(banner()).toBeTruthy());
      fireEvent.change(draft(), { target: { value: 'half written' } });
      usePage.mockImplementation(() => missing);
      accessApi.progress.mockResolvedValue(progress({ state: 'failed', stage: null, code: 'CONFLICT' }));
      await reread(mounted.client);
      await waitFor(() => expect(screen.getByTestId('page-move-failed')).toBeTruthy());
      mounted.rerender(createElement(PageView, { path: PATH }));
      expect(draft().value).toBe('half written');
      expect(moved()).toBeNull();
    });

    it('keeps text written after the move ended but before the Page was read again', async () => {
      const mounted = mount({}, found);
      await waitFor(() => expect(banner()).toBeTruthy());
      accessApi.progress.mockResolvedValue(progress({ state: 'applied', stage: null, done: 7 }));
      await reread(mounted.client);
      await waitFor(() => expect(window.localStorage.getItem(RECORDS)).toBeNull());
      fireEvent.change(draft(), { target: { value: 'half written' } });
      usePage.mockImplementation(() => redirected);
      mounted.rerender(createElement(PageView, { path: PATH }));
      expect(draft().value).toBe('half written');
      expect(routerReplace).not.toHaveBeenCalled();
    });

    it('lets go of what it kept once the path is left', async () => {
      const mounted = mount({}, found);
      await waitFor(() => expect(banner()).toBeTruthy());
      fireEvent.change(draft(), { target: { value: 'half written' } });
      await endMove(mounted, redirected);
      fireEvent.change(draft(), { target: { value: '' } });
      usePage.mockImplementation(() => found);
      mounted.rerender(createElement(PageView, { path: '/elsewhere' }));
      usePage.mockImplementation(() => redirected);
      mounted.rerender(createElement(PageView, { path: PATH }));
      expect(routerReplace).toHaveBeenCalledWith(`/archive/moving?redirectFrom=${encodeURIComponent(PATH)}`);
      expect(moved()).toBeNull();
    });

    it('keeps it while the move is still running', async () => {
      const mounted = mount({}, found);
      await waitFor(() => expect(banner()).toBeTruthy());
      fireEvent.change(draft(), { target: { value: 'half written' } });
      usePage.mockImplementation(() => missing);
      mounted.rerender(createElement(PageView, { path: PATH }));
      expect(draft().value).toBe('half written');
      expect(moved()).toBeNull();
    });

    it('follows the redirect as before when nothing was written', async () => {
      const mounted = mount({}, found);
      await waitFor(() => expect(banner()).toBeTruthy());
      await endMove(mounted, redirected);
      expect(routerReplace).toHaveBeenCalledWith(`/archive/moving?redirectFrom=${encodeURIComponent(PATH)}`);
      expect(moved()).toBeNull();
    });
  });

  it('offers to create again while the move waits for a repair', async () => {
    accessApi.progress.mockResolvedValue(progress({ state: 'needs-recovery', stage: 'writing' }));
    mount();
    await waitFor(() => expect(screen.getByRole('button', { name: m['page.create_page']() })).toBeTruthy());
    expect(screen.getByText(m['page.not_found_title']())).toBeTruthy();
    expect(banner()).toHaveTextContent(m['page.hierarchy.move_needs_recovery']());
  });

  it('says it is preparing until the first count is read', () => {
    accessApi.progress.mockReturnValue(new Promise(() => undefined));
    mount();
    expect(banner()).toHaveTextContent(m['page.hierarchy.move_preparing']());
  });

  it('drops what it said about a failed move once the path is left', async () => {
    accessApi.progress.mockResolvedValue(progress({ state: 'failed', stage: null, code: 'CONFLICT' }));
    const { rerender } = mount();
    await waitFor(() => expect(screen.getByTestId('page-move-failed')).toBeTruthy());
    rerender(createElement(PageView, { path: '/elsewhere' }));
    rerender(createElement(PageView, { path: PATH }));
    expect(screen.queryByTestId('page-move-failed')).toBeNull();
  });
});
