import { type ListPagesResponse, type Page, type PageListRow, PageStatusEnum } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import type { PropsWithChildren, ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makePage } from '@/lib/test-utils/factories';
import { nextLinkMockModule } from '@/lib/test-utils/mocks';

const { usePageList, listGet, progressGet } = vi.hoisted(() => ({ usePageList: vi.fn(), listGet: vi.fn(), progressGet: vi.fn() }));
vi.mock('@/lib/use-page-list', () => ({ usePageList }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { pages: { list: { $get: listGet }, 'access-operations': { ':operationId': { $get: progressGet } } } },
}));
// The current-revision lookup used to judge a past-revision portal (a disabled query unless asked for).
const { usePage } = vi.hoisted(() => ({ usePage: vi.fn() }));
vi.mock('@/lib/use-page', () => ({ usePage }));
const { routerPush } = vi.hoisted(() => ({ routerPush: vi.fn() }));
const { authUser } = vi.hoisted(() => ({ authUser: { value: null as { id: string; username: string } | null } }));
const { useAuth, useAppInfo } = vi.hoisted(() => ({
  useAuth: vi.fn(() => ({ user: authUser.value })),
  useAppInfo: vi.fn(() => ({ data: undefined })),
}));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo }));
// The edit gate has its own tests (use-page-level-gate.test.ts); here it allows everything.
vi.mock('@/lib/use-page-level-gate', async () => {
  const { canEditPageBodyInWeb } = await vi.importActual<typeof import('@/lib/page-editability')>('@/lib/page-editability');
  return {
    usePageLevelGate: () => ({ denies: () => false }),
    useCanEditPageBodyInWeb: (_pageId: string | null, current: Parameters<typeof canEditPageBodyInWeb>[0]) => canEditPageBodyInWeb(current),
  };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: routerPush }) }));
vi.mock('next/link', () => nextLinkMockModule());
// The header / banner / body pieces pull in the renderer and the api client.
// The banner is a stub rather than `null` because whether page-list renders
// it at all is what the portalize-banner tests below look at.
vi.mock('@/components/page-view/page-content', () => ({ PageContent: () => null }));
vi.mock('@/components/page-view/portalize-banner', () => ({ PortalizeBanner: () => <div data-testid="portalize-banner-stub" /> }));
vi.mock('@/components/create-page/create-page-dialog', () => ({ CreatePageCtaButton: () => null, CreatePageListButton: () => null }));
vi.mock('./portal-meta-bar', async () => {
  const { CommentForm } = await vi.importActual<typeof import('@/components/page-comments/comment-form')>('@/components/page-comments/comment-form');
  return { PortalMetaBar: () => <CommentForm isSubmitting={false} error={null} onSubmit={() => undefined} /> };
});
vi.mock('@/components/page-view/stale-revision-banner', () => ({ StaleRevisionBanner: () => null }));
const { portalHeaderProps } = vi.hoisted(() => ({ portalHeaderProps: [] as Array<{ onEdit?: () => void }> }));
vi.mock('./portal-header', () => ({
  PortalHeader: (props: { onEdit?: () => void }) => {
    portalHeaderProps.push(props);
    return null;
  },
  PortalOverline: () => null,
}));

import * as m from '@paraglide/messages.js';
import { pageKeys } from '@/lib/page-query-keys';
import { PageList } from './page-list';

/** The view reads a move's progress, so it needs a client; a test with a client of its own nests it inside. */
const render = (ui: ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return renderBare(ui, { wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
};

/** A row at `path`, with an `_id` of its own so rows can share a list. */
const pageAt = (path: string) => makePage({ _id: `id:${path}`, path });

/** A listing as the server sends it: every page states the caller's access, unknown (null) in these fixtures. */
type ListFixture = Omit<Partial<ListPagesResponse>, 'pages' | 'portalPage' | 'contentPage'> & {
  pages?: PageListRow[];
  portalPage?: Page | null;
  contentPage?: Page | null;
};
const withAccess = <T extends object>(page: T) => ({ ...page, access: null });

const serve = ({ pages, portalPage, contentPage, ...response }: ListFixture) => {
  usePageList.mockReturnValue({
    data: {
      pages: (pages ?? []).map(withAccess),
      pager: { prev: null, next: null, offset: 0 },
      portalPage: portalPage ? withAccess(portalPage) : null,
      contentPage: contentPage ? withAccess(contentPage) : null,
      total: 0,
      portalPathOccupied: false,
      ...response,
    } satisfies ListPagesResponse,
    isLoading: false,
    error: null,
  });
};

/** The row for `path` — its title cell carries the full path. */
const row = (path: string) => screen.queryByTitle(path);

beforeEach(() => {
  usePage.mockReturnValue({
    page: null,
    isLoading: false,
    isError: false,
    error: null,
    notFound: false,
    notGranted: false,
    redirectTo: null,
    isDeleted: false,
  });
});

afterEach(() => {
  cleanup();
  usePageList.mockReset();
  listGet.mockReset();
  useAuth.mockReset().mockImplementation(() => ({ user: authUser.value }));
  useAppInfo.mockReset().mockImplementation(() => ({ data: undefined }));
  usePage.mockReset();
  routerPush.mockReset();
  portalHeaderProps.length = 0;
  authUser.value = null;
});

describe('PageList of a folder whose path is also a page', () => {
  // Listing `/xxx/yyy/aa/` while a page lives at `/xxx/yyy/aa`: the server
  // hands that page back as `contentPage`, separate from the rows under it.
  it('lists the same-named page first, ahead of the pages inside the folder', () => {
    serve({ pages: [pageAt('/xxx/yyy/aa/bb')], contentPage: pageAt('/xxx/yyy/aa'), total: 1 });
    render(<PageList initialParams={{ path: '/xxx/yyy/aa/' }} />);

    expect(screen.getAllByTitle(/^\/xxx\/yyy\/aa(\/bb)?$/).map((el) => el.getAttribute('title'))).toEqual(['/xxx/yyy/aa', '/xxx/yyy/aa/bb']);
    expect(row('/xxx/yyy/aa')?.closest('a')?.getAttribute('href')).toBe('/xxx/yyy/aa');
  });

  it('lists the same-named page even when nothing sits inside the folder yet', () => {
    serve({ pages: [], contentPage: pageAt('/xxx/yyy/zz') });
    render(<PageList initialParams={{ path: '/xxx/yyy/zz/' }} />);

    expect(row('/xxx/yyy/zz')?.closest('a')?.getAttribute('href')).toBe('/xxx/yyy/zz');
  });

  it('pins it to the first page of results only', () => {
    serve({ pages: [pageAt('/xxx/yyy/aa/bb')], pager: { prev: 0, next: null, offset: 100 }, contentPage: pageAt('/xxx/yyy/aa') });
    render(<PageList initialParams={{ path: '/xxx/yyy/aa/', offset: 100 }} />);

    expect(row('/xxx/yyy/aa/bb')).not.toBeNull();
    expect(row('/xxx/yyy/aa')).toBeNull();
  });
});

describe('PageList — portalize banner at the content-page fallback (RFC-0020, AC-CH-5)', () => {
  it('shows the portalize banner when the content page at the stripped path is Markdown', () => {
    serve({ contentPage: makePage({ _id: 'id:/foo', path: '/foo', contentType: 'markdown' }) });
    render(<PageList initialParams={{ path: '/foo/' }} disableCreatePortal />);

    expect(screen.queryByTestId('portalize-banner-stub')).not.toBeNull();
  });

  it('hides the portalize banner when the content page at the stripped path is an artifact', () => {
    serve({ contentPage: makePage({ _id: 'id:/foo', path: '/foo', contentType: 'artifact' }) });
    render(<PageList initialParams={{ path: '/foo/' }} disableCreatePortal />);

    expect(screen.queryByTestId('portalize-banner-stub')).toBeNull();
    // The page itself is still listed — only the banner is withheld.
    expect(row('/foo')).not.toBeNull();
  });
});

describe('D-4(6)の単一ページ404cache→別session rename→30秒以内の一覧応答trueでcreate/portalize非表示、falseでhidden/不在とも同じ通常条件・未取得で抑止、実portal/content/own draft回帰', () => {
  const createPortal = () => screen.queryByRole('button', { name: m['page_list.create_portal']() });

  describe('offers Create Portal and the portalize banner only when the listing says the path is free', () => {
    it('D-4(6)の単一ページ404cache→別session rename→30秒以内の一覧応答trueでcreate/portalize非表示、falseでhidden/不在とも同じ通常条件・未取得で抑止、実portal/content/own draft回帰', () => {
      serve({ portalPathOccupied: false });
      render(<PageList initialParams={{ path: '/free/' }} />);
      expect(createPortal()).not.toBeNull();
      cleanup();

      serve({ portalPathOccupied: true });
      render(<PageList initialParams={{ path: '/taken/' }} />);
      expect(createPortal()).toBeNull();
      cleanup();

      serve({ contentPage: makePage({ _id: 'id:/foo', path: '/foo', contentType: 'markdown' }), portalPathOccupied: true });
      render(<PageList initialParams={{ path: '/foo/' }} disableCreatePortal />);
      expect(screen.queryByTestId('portalize-banner-stub')).toBeNull();
      // The content page is still listed; only the offer to portalize into the taken path is withheld.
      expect(row('/foo')).not.toBeNull();
    });
  });

  describe('offers nothing while the listing has not answered', () => {
    it('D-4(6)の単一ページ404cache→別session rename→30秒以内の一覧応答trueでcreate/portalize非表示、falseでhidden/不在とも同じ通常条件・未取得で抑止、実portal/content/own draft回帰', () => {
      usePageList.mockReturnValue({ data: undefined, isLoading: true, error: null });
      render(<PageList initialParams={{ path: '/pending/' }} />);
      expect(createPortal()).toBeNull();
    });
  });

  describe('keeps treating a draft portal it does not render as a free path', () => {
    it('D-4(6)の単一ページ404cache→別session rename→30秒以内の一覧応答trueでcreate/portalize非表示、falseでhidden/不在とも同じ通常条件・未取得で抑止、実portal/content/own draft回帰', () => {
      serve({ portalPage: makePage({ _id: 'id:/d/', path: '/d/', status: 'draft' }), portalPathOccupied: false });
      render(<PageList initialParams={{ path: '/d/' }} />);
      // Someone else's draft portal is not rendered as the portal card; the path is still free to the reader.
      expect(createPortal()).not.toBeNull();
    });
  });

  describe('against the real list query', () => {
    const renderWithClient = (client: QueryClient, path: string) =>
      render(
        <QueryClientProvider client={client}>
          <PageList initialParams={{ path }} />
        </QueryClientProvider>,
      );

    const listing = (body: Partial<ListPagesResponse>) => ({
      ok: true,
      json: async () => ({
        pages: [],
        pager: { prev: null, next: null, offset: 0 },
        portalPage: null,
        contentPage: null,
        total: 0,
        portalPathOccupied: false,
        ...body,
      }),
    });

    describe('follows a listing that reports a readable stub, not a cached 404 of the single Page read at that path', () => {
      it('D-4(6)の単一ページ404cache→別session rename→30秒以内の一覧応答trueでcreate/portalize非表示、falseでhidden/不在とも同じ通常条件・未取得で抑止、実portal/content/own draft回帰', async () => {
        const actual = await vi.importActual<typeof import('@/lib/use-page-list')>('@/lib/use-page-list');
        usePageList.mockImplementation(actual.usePageList);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        // The single Page read of the old portal path answered 404 before another session renamed a Page away
        // from it (leaving a redirect stub). That cached answer is still fresh when the listing is fetched again.
        await client.prefetchQuery({ queryKey: pageKeys.detail({ path: '/old/' }), queryFn: () => Promise.reject(new Error('Page not found')) });
        expect(client.getQueryState(pageKeys.detail({ path: '/old/' }))?.status).toBe('error');

        listGet.mockResolvedValue(listing({ portalPage: null, portalPathOccupied: true }));
        renderWithClient(client, '/old/');
        await waitFor(() => expect(listGet).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
        expect(createPortal()).toBeNull();
        expect(client.getQueryState(pageKeys.detail({ path: '/old/' }))?.status).toBe('error');
      });
    });

    describe('offers Create Portal from the same query when the listing reports the path free', () => {
      it('D-4(6)の単一ページ404cache→別session rename→30秒以内の一覧応答trueでcreate/portalize非表示、falseでhidden/不在とも同じ通常条件・未取得で抑止、実portal/content/own draft回帰', async () => {
        const actual = await vi.importActual<typeof import('@/lib/use-page-list')>('@/lib/use-page-list');
        usePageList.mockImplementation(actual.usePageList);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        listGet.mockResolvedValue(listing({ portalPathOccupied: false }));
        renderWithClient(client, '/fresh/');
        await waitFor(() => expect(createPortal()).not.toBeNull());
      });
    });
  });
});

describe('PageList of a folder with no page, under model authority', () => {
  const accessButton = () => screen.queryByRole('button', { name: m['edit.page_access.open']() });
  const signedInUnder = (authorityMode: 'model' | 'legacy') => {
    useAuth.mockImplementation(() => ({ user: { id: 'u1', username: 'alice' }, isAuthenticated: true }) as never);
    useAppInfo.mockImplementation(() => ({ data: { authorityMode } }) as never);
  };

  it('explains that access is set on a page and offers to create the portal', () => {
    signedInUnder('model');
    serve({ pages: [pageAt('/hr/recruiting/a')], total: 1, portalPathOccupied: false });
    render(<PageList initialParams={{ path: '/hr/recruiting/' }} />);

    fireEvent.click(accessButton() as HTMLElement);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(m['page_list.folder_access_title']());
    expect(dialog).toHaveTextContent(m['page_list.folder_access_body']());
    expect(within(dialog).getByRole('button', { name: m['page_list.create_portal']() })).toBeInTheDocument();
  });

  it('offers no access entry under legacy authority', () => {
    signedInUnder('legacy');
    serve({ pages: [pageAt('/hr/recruiting/a')], total: 1, portalPathOccupied: false });
    render(<PageList initialParams={{ path: '/hr/recruiting/' }} />);
    expect(accessButton()).toBeNull();
  });

  it('offers no access entry on the root list, whose access is the wiki-wide default', () => {
    signedInUnder('model');
    serve({ pages: [pageAt('/a')], total: 1, portalPathOccupied: true });
    render(<PageList initialParams={{ path: '/' }} />);
    expect(accessButton()).toBeNull();
  });
});

describe('PageList of a path where a Page stands that the caller may not read', () => {
  const createPortal = () => screen.queryByRole('button', { name: m['page_list.create_portal']() });
  const pageRead = (answer: { isLoading?: boolean; notFound?: boolean; notGranted?: boolean }) =>
    usePage.mockImplementation((params: { path?: string }) => ({
      page: null,
      isError: false,
      error: null,
      redirectTo: null,
      isDeleted: false,
      isLoading: false,
      notFound: false,
      notGranted: false,
      ...(params.path === '/hr/salary/' ? answer : {}),
    }));

  it('shows that the page cannot be viewed, with no folder, no rows and nothing to create', () => {
    pageRead({ notGranted: true });
    serve({ pages: [pageAt('/hr/salary/2026')], total: 1, portalPathOccupied: false });
    render(<PageList initialParams={{ path: '/hr/salary/' }} />);

    expect(screen.getByText(m['page.read_forbidden_title']())).toBeInTheDocument();
    expect(screen.getByText(m['page.read_forbidden_body']())).toBeInTheDocument();
    expect(createPortal()).toBeNull();
    expect(row('/hr/salary/2026')).toBeNull();
    expect(screen.queryByText(m['page_list.empty_default']())).toBeNull();
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  });

  it('offers nothing while the page read has not answered, and the folder view once it says no Page is there', () => {
    pageRead({ isLoading: true });
    serve({ pages: [], portalPathOccupied: false });
    const { rerender } = render(<PageList initialParams={{ path: '/hr/salary/' }} />);
    expect(createPortal()).toBeNull();

    pageRead({ notFound: true });
    rerender(<PageList initialParams={{ path: '/hr/salary/' }} />);
    expect(createPortal()).not.toBeNull();
    expect(screen.queryByText(m['page.read_forbidden_title']())).toBeNull();
  });

  it('does not ask the page read when the listing already shows a Page at the path', () => {
    pageRead({ notGranted: true });
    serve({ contentPage: makePage({ _id: 'id:/hr/salary', path: '/hr/salary' }) });
    render(<PageList initialParams={{ path: '/hr/salary/' }} />);

    expect(usePage.mock.calls.every(([params]) => (params as { path?: string }).path === undefined)).toBe(true);
    expect(screen.queryByText(m['page.read_forbidden_title']())).toBeNull();
  });
});

describe('PageList — body-less rows beside full portal / content pages', () => {
  const leanRow = (path: string): PageListRow => ({
    ...makePage({ _id: `id:${path}`, path }),
    revision: { _id: `rev:${path}`, path, format: 'markdown', createdAt: '2026-05-01T00:00:00.000Z', contentType: 'markdown' },
  });

  it('lists body-less rows together with a full contentPage', () => {
    serve({ pages: [leanRow('/foo/bar')], contentPage: pageAt('/foo'), total: 1 });
    render(<PageList initialParams={{ path: '/foo/' }} />);

    expect(row('/foo/bar')?.closest('a')?.getAttribute('href')).toBe('/foo/bar');
    expect(row('/foo')).not.toBeNull();
  });

  it('lists body-less rows below a full portalPage and renders the portal header', () => {
    serve({ pages: [leanRow('/foo/bar')], portalPage: makePage({ _id: 'portal-1', path: '/foo/' }) as never, total: 1 });
    render(<PageList initialParams={{ path: '/foo/' }} />);

    expect(row('/foo/bar')?.closest('a')?.getAttribute('href')).toBe('/foo/bar');
    expect(portalHeaderProps.length).toBeGreaterThan(0);
  });
});

describe('PageList — fetch failure', () => {
  it('shows the error state instead of an empty list', () => {
    usePageList.mockReturnValue({ data: undefined, isLoading: false, error: new Error('Failed to fetch page list') });
    render(<PageList initialParams={{ path: '/foo/' }} />);

    expect(screen.getByText(m['page_list.failed_to_load']())).toBeTruthy();
  });
});

describe('PageList — body edit entry (artifact-edit-guard, AC-01)', () => {
  /** A portal document whose viewed revision has `kind`; `latest` is the page's current revision id. */
  const portal = (kind: 'markdown' | 'artifact' | undefined, overrides: Record<string, unknown> = {}) =>
    makePage({
      _id: 'portal-1',
      path: '/foo/',
      revision: { _id: 'rev-1', path: '/foo/', body: '', format: 'markdown', createdAt: '2026-05-01T00:00:00.000Z', contentType: kind },
      latestRevision: 'rev-1',
      ...overrides,
    } as never);

  const edit = () => portalHeaderProps.at(-1)?.onEdit;

  it('gives a Markdown portal an edit callback that goes to the page-id editor', () => {
    serve({ portalPage: portal('markdown') as never });
    render(<PageList initialParams={{ path: '/foo/' }} />);
    expect(typeof edit()).toBe('function');
    edit()?.();
    expect(routerPush).toHaveBeenCalledWith('/_edit?page_id=portal-1');
  });

  it('gives an artifact portal no edit callback', () => {
    serve({ portalPage: portal('artifact') as never });
    render(<PageList initialParams={{ path: '/foo/' }} />);
    expect(edit()).toBeUndefined();
  });

  it('does not look up the current revision for a normal portal view', () => {
    serve({ portalPage: portal('markdown') as never });
    render(<PageList initialParams={{ path: '/foo/' }} />);
    expect(usePage).toHaveBeenCalledWith({ page_id: undefined });
  });

  describe('opened at a past revision', () => {
    const stale = (kind: 'markdown' | 'artifact') => portal(kind, { latestRevision: 'rev-now' });
    const current = (kind: 'markdown' | 'artifact') => ({
      page: { _id: 'portal-1', revision: { _id: 'rev-now', contentType: kind } },
      isLoading: false,
    });

    it('judges by the portal current revision: an old Markdown version of a now-artifact portal has no edit callback', () => {
      usePage.mockReturnValue(current('artifact'));
      serve({ portalPage: stale('markdown') as never });
      render(<PageList initialParams={{ path: '/foo/' }} />);
      expect(usePage).toHaveBeenCalledWith({ page_id: 'portal-1' });
      expect(edit()).toBeUndefined();
    });

    it('offers it when the current revision is Markdown, and nothing while it is still loading', () => {
      usePage.mockReturnValue(current('markdown'));
      serve({ portalPage: stale('artifact') as never });
      render(<PageList initialParams={{ path: '/foo/' }} />);
      expect(typeof edit()).toBe('function');

      cleanup();
      portalHeaderProps.length = 0;
      usePage.mockReturnValue({ page: null, isLoading: true });
      render(<PageList initialParams={{ path: '/foo/' }} />);
      expect(edit()).toBeUndefined();
    });
  });

  describe('own draft portal (the "Continue portal draft" entry)', () => {
    const draft = (kind: 'markdown' | 'artifact') =>
      portal(kind, {
        status: PageStatusEnum.DRAFT,
        creator: { _id: 'me', username: 'me', name: 'Me', email: 'm@example.com', createdAt: '2026-01-01T00:00:00.000Z' },
      });
    const continueLabel = () => m['page_list.continue_portal_draft']();

    const renderAsMe = () => {
      render(<PageList initialParams={{ path: '/foo/' }} />);
    };

    it('shows the continue button for a Markdown draft and navigates to its editor', async () => {
      authUser.value = { id: 'me', username: 'me' };
      serve({ portalPage: draft('markdown') as never });
      renderAsMe();
      const button = screen.getByRole('button', { name: continueLabel() });
      button.click();
      expect(routerPush).toHaveBeenCalledWith('/_edit?page_id=portal-1');
    });

    it('keeps the draft notice but drops the continue button for an artifact draft', () => {
      authUser.value = { id: 'me', username: 'me' };
      serve({ portalPage: draft('artifact') as never });
      renderAsMe();
      expect(screen.queryByRole('button', { name: continueLabel() })).toBeNull();
      expect(screen.getByText(m['page_list.portal_draft_notice']())).toBeTruthy();
    });
  });
});

describe('the banner of a folder move', () => {
  const RECORDS = 'crowi.pageAccess.runningOperations';
  const mount = (path: string) => {
    serve({ pages: [] });
    authUser.value = { id: 'u1', username: 'alice' };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <PageList initialParams={{ path }} />
      </QueryClientProvider>,
    );
  };

  beforeEach(() => {
    window.localStorage.setItem(
      RECORDS,
      JSON.stringify([{ kind: 'move', actorId: 'u1', pageId: '', pagePath: '/team/', toPath: '/archive/team', operationId: 'op-f' }]),
    );
    progressGet.mockResolvedValue({
      status: 200,
      json: async () => ({ operationId: 'op-f', state: 'running', stage: 'releasing', done: 3, total: 7, code: null }),
    });
  });
  afterEach(() => window.localStorage.clear());

  it.each(['/team/', '/archive/team/'])('counts the Pages on %s', async (path) => {
    mount(path);
    await waitFor(() => expect(screen.getByTestId('page-move-progress')).toHaveTextContent('3 / 7'));
  });

  it('offers nothing to create while the folder is moving', () => {
    mount('/team/');
    expect(screen.queryByRole('button', { name: m['page_list.create_portal']() })).toBeNull();
    expect(screen.queryByText(m['page_list.empty_default']())).toBeNull();
  });

  // The rename dialog lives in this menu: taking the menu away would close the dialog that just started the move.
  it('keeps the folder menu while the folder is moving', () => {
    mount('/team/');
    expect(screen.getByRole('button', { name: m['page.action_more']() })).toBeInTheDocument();
  });

  it('keeps a comment not yet sent when the portal goes away with the move', async () => {
    serve({ pages: [], portalPage: pageAt('/team/') });
    authUser.value = { id: 'u1', username: 'alice' };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view = () => (
      <QueryClientProvider client={client}>
        <PageList initialParams={{ path: '/team/' }} />
      </QueryClientProvider>
    );
    const { rerender } = render(view());
    const draft = () => screen.getByLabelText(m['page_comments.body_aria']()) as HTMLTextAreaElement;
    fireEvent.change(draft(), { target: { value: 'half written' } });
    serve({ pages: [] });
    rerender(view());
    expect(draft().value).toBe('half written');
  });

  it('is not shown on another folder', () => {
    mount('/other/');
    expect(screen.queryByTestId('page-move-progress')).toBeNull();
  });
});
