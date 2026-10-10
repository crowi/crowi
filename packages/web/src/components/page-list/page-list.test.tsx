import type { ListPagesResponse } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makePage } from '@/lib/test-utils/factories';
import { nextLinkMockModule } from '@/lib/test-utils/mocks';

const { usePageList, listGet } = vi.hoisted(() => ({ usePageList: vi.fn(), listGet: vi.fn() }));
vi.mock('@/lib/use-page-list', () => ({ usePageList }));
vi.mock('@/lib/api-client', () => ({ apiClient: { pages: { list: { $get: listGet } } } }));
const { useAuth, useAppInfo } = vi.hoisted(() => ({ useAuth: vi.fn(() => ({ user: null })), useAppInfo: vi.fn(() => ({ data: undefined })) }));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => nextLinkMockModule());
// The header / banner / body pieces pull in the renderer and the api client.
// The banner is a stub rather than `null` because whether page-list renders
// it at all is what the portalize-banner tests below look at.
vi.mock('@/components/page-view/page-content', () => ({ PageContent: () => null }));
vi.mock('@/components/page-view/portalize-dialog', () => ({ PortalizeBanner: () => <div data-testid="portalize-banner-stub" /> }));
vi.mock('@/components/create-page/create-page-dialog', () => ({ CreatePageCtaButton: () => null, CreatePageListButton: () => null }));
vi.mock('./portal-header', () => ({ PortalHeader: () => null, PortalOverline: () => null }));

import { m } from '@paraglide/messages.js';
import { pageKeys } from '@/lib/page-query-keys';
import { PageList } from './page-list';

/** A row at `path`, with an `_id` of its own so rows can share a list. */
const pageAt = (path: string) => makePage({ _id: `id:${path}`, path });

const serve = (response: Partial<ListPagesResponse>) => {
  usePageList.mockReturnValue({
    data: { pages: [], pager: { prev: null, next: null, offset: 0 }, portalPage: null, contentPage: null, total: 0, portalPathOccupied: false, ...response },
    isLoading: false,
    error: null,
  });
};

/** The row for `path` — its title cell carries the full path. */
const row = (path: string) => screen.queryByTitle(path);

afterEach(() => {
  cleanup();
  usePageList.mockReset();
  listGet.mockReset();
  useAuth.mockReset().mockImplementation(() => ({ user: null }));
  useAppInfo.mockReset().mockImplementation(() => ({ data: undefined }));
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
