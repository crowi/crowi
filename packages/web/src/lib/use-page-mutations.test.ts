import * as m from '@paraglide/messages.js';
import { overwriteGetLocale } from '@paraglide/runtime.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock `apiClient` so every mutation call hits our fake instead of the
// network. Each mutation owns its own dedicated fn so a test only needs to
// configure the endpoint(s) it exercises.
const { getPage, putPage, putGrant, deletePage, revertPage, revertToRevision, renamePage, renameSubtree, movePreview } = vi.hoisted(() => ({
  getPage: vi.fn(),
  putPage: vi.fn(),
  putGrant: vi.fn(),
  deletePage: vi.fn(),
  revertPage: vi.fn(),
  revertToRevision: vi.fn(),
  renamePage: vi.fn(),
  renameSubtree: vi.fn(),
  movePreview: vi.fn(),
}));
vi.mock('./api-client', () => ({
  apiClient: {
    pages: {
      $get: getPage,
      $put: putPage,
      $delete: deletePage,
      grant: { $put: putGrant },
      revert: { $post: revertPage },
      'revert-to-revision': { $post: revertToRevision },
      rename: { $post: renamePage },
      'rename-subtree': { $post: renameSubtree },
      'move-preview': { $post: movePreview },
    },
  },
}));

import { PAGE_LIST_FAMILY_ROOT, pageAccessKeys, pageHistoryKeys, pageKeys, userPageKeys } from './page-query-keys';
import { draftsKeys } from './use-drafts';
import { usePage } from './use-page';
import {
  invalidatePageContentQueries,
  refreshPageQueriesAfterSave,
  PageRevisionConflictError,
  useDeletePage,
  useMovePreview,
  useRenamePage,
  useRenameSubtree,
  useRevertDeletedPage,
  useRevertToRevision,
  useSetPageGrant,
  useUpdatePage,
} from './use-page-mutations';

beforeEach(() => {
  getPage.mockReset();
  putPage.mockReset();
  putGrant.mockReset();
  deletePage.mockReset();
  revertPage.mockReset();
  revertToRevision.mockReset();
  renamePage.mockReset();
  renameSubtree.mockReset();
  movePreview.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

/** Fresh QueryClient + `invalidateQueries` spy + wrapper, shared by every mutation test below. */
function makeMutationContext() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return { client, invalidateSpy, wrapper };
}

/** True if any `invalidateQueries({ predicate })` call would match a subpages query key — the
 * shape `use-page-mutations.ts`/`use-drafts.ts` use for `userPageKeys.isSubpagesQuery`. */
function wasSubpagesInvalidated(invalidateSpy: { mock: { calls: unknown[][] } }): boolean {
  return invalidateSpy.mock.calls
    .map((call) => (call[0] as { predicate?: (q: { queryKey: readonly unknown[] }) => boolean })?.predicate)
    .filter((predicate): predicate is (q: { queryKey: readonly unknown[] }) => boolean => typeof predicate === 'function')
    .some((predicate) => predicate({ queryKey: userPageKeys.subpagesAll('alice') }));
}

function wasQueryKeyInvalidated(invalidateSpy: { mock: { calls: unknown[][] } }, queryKey: readonly unknown[]): boolean {
  return invalidateSpy.mock.calls.some((call) => {
    const invalidated = (call[0] as { queryKey?: readonly unknown[] } | undefined)?.queryKey;
    return invalidated != null && JSON.stringify(invalidated) === JSON.stringify(queryKey);
  });
}

describe('invalidatePageContentQueries', () => {
  // The portal-staleness bug: a body save invalidated the single-page
  // detail family (`pageKeys.all`) but forgot the list/portal family
  // (`PAGE_LIST_FAMILY_ROOT`), so a portal view (driven by `usePageList` →
  // `pageListKeys`) kept serving the pre-edit revision. This helper is the
  // single source of truth shared by BOTH save paths (realtime
  // `crowi:save` + HTTP `useUpdatePage`) so the set can never drift again.
  // Asserting against the `page-query-keys.ts` registry exports (rather
  // than bare literals) means a future root-string rename fails to
  // compile here instead of silently drifting.
  it('invalidates every query family that reflects a page body change', () => {
    const invalidateQueries = vi.fn();
    invalidatePageContentQueries({ invalidateQueries } as never);

    const keys = invalidateQueries.mock.calls.map((c) => c[0].queryKey);
    expect(keys).toContainEqual(pageKeys.all);
    expect(keys).toContainEqual(PAGE_LIST_FAMILY_ROOT);
    expect(keys).toContainEqual(pageHistoryKeys.all);
    expect(keys).toContainEqual(draftsKeys.all);
  });
});

describe('refreshPageQueriesAfterSave', () => {
  const answer = (status: number, body: unknown = {}) => ({ status, ok: status === 200, json: async () => body });

  it('the page view opened right after the first save of a new page never reports it missing', async () => {
    const { client, wrapper } = makeMutationContext();
    getPage.mockResolvedValueOnce(answer(404));
    // The editor's own lookup of the path stays mounted until the navigation commits.
    const editor = renderHook(() => usePage({ path: '/new' }), { wrapper });
    await waitFor(() => expect(editor.result.current.notFound).toBe(true));

    getPage.mockResolvedValue(answer(200, { page: { _id: 'p1', path: '/new' } }));
    act(() => refreshPageQueriesAfterSave(client, '/new'));
    const seen: boolean[] = [];
    const view = renderHook(
      () => {
        const state = usePage({ path: '/new', revision_id: undefined });
        seen.push(state.notFound);
        return state;
      },
      { wrapper },
    );

    await waitFor(() => expect(view.result.current.page?._id).toBe('p1'));
    expect(seen).not.toContain(true);
  });

  it('keeps showing an existing page while its new content loads', async () => {
    const { client } = makeMutationContext();
    const data = { page: { _id: 'p1', path: '/old' }, notFound: false, notGranted: false };
    client.setQueryData(pageKeys.detail({ path: '/old' }), data);

    refreshPageQueriesAfterSave(client, '/old');

    expect(client.getQueryData(pageKeys.detail({ path: '/old' }))).toEqual(data);
    expect(client.getQueryState(pageKeys.detail({ path: '/old' }))?.isInvalidated).toBe(true);
  });
});

describe('Q-1 の共通 invalidation helper の既存全 family と pageAccess', () => {
  it('keeps every existing family and adds the whole page access family', () => {
    const invalidateQueries = vi.fn();
    invalidatePageContentQueries({ invalidateQueries } as never);
    const keys = invalidateQueries.mock.calls.map((c) => c[0].queryKey);
    expect(keys).toEqual([pageKeys.all, PAGE_LIST_FAMILY_ROOT, pageHistoryKeys.all, draftsKeys.all, pageAccessKeys.all]);
    // The family root covers every Page's summary and policy, not only one id.
    expect(pageAccessKeys.summary('p1').slice(0, pageAccessKeys.all.length)).toEqual([...pageAccessKeys.all]);
    expect(pageAccessKeys.policy('p2').slice(0, pageAccessKeys.all.length)).toEqual([...pageAccessKeys.all]);
  });
});

describe('useUpdatePage', () => {
  it('invalidates the page-list / portal family on success (regression: portal stayed stale)', async () => {
    putPage.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/some-page/' } }) });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useUpdatePage(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', body: '# updated' });
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const keys = invalidateSpy.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toContainEqual(pageKeys.all);
    expect(keys).toContainEqual(PAGE_LIST_FAMILY_ROOT);
  });

  it('AC-03: declares the Markdown body kind on every update, and the revert / grant mutations send no such header', async () => {
    putPage.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/some-page/' } }) });
    revertToRevision.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/some-page/' } }) });
    putGrant.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/some-page/' } }) });
    const { wrapper } = makeMutationContext();

    const update = renderHook(() => useUpdatePage(), { wrapper });
    await act(async () => {
      await update.result.current.mutateAsync({ page_id: 'p1', body: '# updated' });
    });
    expect(putPage).toHaveBeenCalledWith({ json: { page_id: 'p1', body: '# updated' }, header: { 'x-crowi-page-content-type': 'markdown' } });

    const revert = renderHook(() => useRevertToRevision(), { wrapper });
    await act(async () => {
      await revert.result.current.mutateAsync({ page_id: 'p1', revision_id: 'r1' });
    });
    expect(revertToRevision).toHaveBeenCalledWith({ json: { page_id: 'p1', revision_id: 'r1' } });

    const grant = renderHook(() => useSetPageGrant(), { wrapper });
    await act(async () => {
      await grant.result.current.mutateAsync({ page_id: 'p1', grant: 1 });
    });
    expect(putGrant).toHaveBeenCalledWith({ json: { page_id: 'p1', grant: 1 } });
  });

  describe('D-5 の useUpdatePage payload と専用 useSetPageGrant', () => {
    it('sends exactly the body-update request (no grant key) and leaves the subpages cache alone', async () => {
      putPage.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/some-page' } }) });
      const { invalidateSpy, wrapper } = makeMutationContext();

      const { result } = renderHook(() => useUpdatePage(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({ page_id: 'p1', body: '# updated', revision_id: 'r1' });
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      expect(putPage).toHaveBeenCalledTimes(1);
      const sent = putPage.mock.calls[0][0] as { json: Record<string, unknown> };
      expect(sent.json).toEqual({ page_id: 'p1', body: '# updated', revision_id: 'r1' });
      expect(Object.keys(sent.json)).not.toContain('grant');
      expect(wasSubpagesInvalidated(invalidateSpy)).toBe(false);
      expect(putGrant).not.toHaveBeenCalled();
    });
  });

  it('changes visibility only through the dedicated grant endpoint', async () => {
    putGrant.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/some-page', grant: 2 } }) });
    const { wrapper } = makeMutationContext();

    const { result } = renderHook(() => useSetPageGrant(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', grant: 2 });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(putGrant).toHaveBeenCalledWith({ json: { page_id: 'p1', grant: 2 } });
    expect(putPage).not.toHaveBeenCalled();
  });
});

describe('useSetPageGrant — subpages invalidation (feature-user-page-subpages-tab)', () => {
  describe('D-6 の適用済み200で useSetPageGrant が返却Pageと既存 query invalidationを維持', () => {
    it('returns the applied Page of a 200 and keeps the existing query invalidation', async () => {
      const applied = { _id: 'p1', path: '/some-page', grant: 4, grantedUsers: ['u1'] };
      putGrant.mockResolvedValue({ ok: true, json: async () => ({ page: applied }) });
      const { invalidateSpy, wrapper } = makeMutationContext();

      const { result } = renderHook(() => useSetPageGrant(), { wrapper });
      let returned: unknown;
      await act(async () => {
        returned = await result.current.mutateAsync({ page_id: 'p1', grant: 4 });
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      expect(returned).toEqual(applied);
      expect(wasQueryKeyInvalidated(invalidateSpy, pageKeys.all)).toBe(true);
      expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
      expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);
    });
  });

  it('invalidates the subpages cache on success (visibility is exactly what grant controls)', async () => {
    putGrant.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/some-page' } }) });
    const { invalidateSpy, wrapper } = makeMutationContext();

    const { result } = renderHook(() => useSetPageGrant(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', grant: 2 });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
  });
});

describe('useSetPageGrant — cache sync and invalidation', () => {
  const detail = (params: Record<string, unknown>) => pageKeys.detail(params as never);
  const seedPage = (extra: Record<string, unknown> = {}) => ({
    page: { _id: 'p1', path: '/a', grant: 1, grantedUsers: ['x'], status: 'published', revision: { _id: 'r1', body: 'BODY' }, ...extra },
    notFound: false,
    notGranted: false,
  });
  const okGrant = (grant: number, grantedUsers: string[]) => ({
    ok: true,
    status: 200,
    json: async () => ({ page: { _id: 'p1', path: '/a', grant, grantedUsers, revision: { _id: 'r-other', body: 'DIFFERENT' }, status: 'wip' } }),
  });

  it('writes only grant / grantedUsers from the response into current detail entries of the same page', async () => {
    putGrant.mockResolvedValue(okGrant(4, ['u1']));
    const { client, wrapper } = makeMutationContext();
    const byPath = detail({ path: '/a' });
    const byId = detail({ page_id: 'p1' });
    const pinned = detail({ page_id: 'p1', revision_id: 'r0' });
    const otherPage = detail({ path: '/b' });
    const nullPage = detail({ path: '/missing' });
    client.setQueryData(byPath, seedPage());
    client.setQueryData(byId, seedPage());
    client.setQueryData(pinned, seedPage({ revision: { _id: 'r0', body: 'OLD' } }));
    client.setQueryData(otherPage, seedPage({ _id: 'p2' }));
    client.setQueryData(nullPage, { page: null, notFound: true, notGranted: false });
    const history = pageHistoryKeys.timeline('p1');
    client.setQueryData(history, { events: [] });

    const { result } = renderHook(() => useSetPageGrant(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', grant: 4 });
    });

    for (const key of [byPath, byId]) {
      const data = client.getQueryData<ReturnType<typeof seedPage>>(key)!;
      expect(data.page.grant).toBe(4);
      expect(data.page.grantedUsers).toEqual(['u1']);
      expect(data.page.revision).toEqual({ _id: 'r1', body: 'BODY' });
      expect(data.page.status).toBe('published');
    }
    expect(client.getQueryData<ReturnType<typeof seedPage>>(pinned)!.page.grant).toBe(1);
    expect(client.getQueryData<ReturnType<typeof seedPage>>(otherPage)!.page.grant).toBe(1);
    expect(client.getQueryData<{ page: null }>(nullPage)!.page).toBeNull();
    expect(client.getQueryData(history)).toEqual({ events: [] });
  });

  it('invalidates page / list / history / subpages and every user pages & bookmarks family, but not the whole user root', async () => {
    putGrant.mockResolvedValue(okGrant(2, ['u1']));
    const { invalidateSpy, wrapper } = makeMutationContext();
    const { result } = renderHook(() => useSetPageGrant(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', grant: 2 });
    });

    expect(wasQueryKeyInvalidated(invalidateSpy, pageKeys.all)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, PAGE_LIST_FAMILY_ROOT)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
    expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);

    const predicates = invalidateSpy.mock.calls
      .map((call) => (call[0] as { predicate?: (q: { queryKey: readonly unknown[] }) => boolean })?.predicate)
      .filter((p): p is (q: { queryKey: readonly unknown[] }) => boolean => typeof p === 'function');
    const matches = (queryKey: readonly unknown[]) => predicates.some((p) => p({ queryKey }));
    expect(matches(userPageKeys.pagesAll('alice'))).toBe(true);
    expect(matches(userPageKeys.pagesDetail('bob', { page: 1, limit: 5 } as never))).toBe(true);
    expect(matches(userPageKeys.pagesInfinite('bob', 20))).toBe(true);
    expect(matches(userPageKeys.bookmarksAll('alice'))).toBe(true);
    expect(matches(userPageKeys.bookmarksInfinite('bob', 20))).toBe(true);
    expect(matches(userPageKeys.profile('alice'))).toBe(false);
    expect(wasQueryKeyInvalidated(invalidateSpy, ['user'])).toBe(false);
  });

  it('keeps the saved value in the cache when the follow-up GET fails (the failure is not the PUT failing)', async () => {
    putGrant.mockResolvedValue(okGrant(4, ['u1']));
    const { client, wrapper } = makeMutationContext();
    const key = detail({ path: '/a' });
    client.setQueryData(key, seedPage());
    const refetch = vi.fn().mockRejectedValue(new Error('GET failed'));
    client.setQueryDefaults(pageKeys.all, { queryFn: refetch });

    const { result } = renderHook(() => useSetPageGrant(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', grant: 4 });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(client.getQueryData<ReturnType<typeof seedPage>>(key)!.page.grant).toBe(4);
  });

  it.each([400, 401, 403, 404, 500])('%i fails with a fixed message and touches no cache (no invalidate, no retry)', async (status) => {
    putGrant.mockResolvedValue({ ok: false, status, json: async () => ({ error: { message: 'raw body' } }) });
    const { client, invalidateSpy, wrapper } = makeMutationContext();
    const key = detail({ path: '/a' });
    client.setQueryData(key, seedPage());
    const { result } = renderHook(() => useSetPageGrant(), { wrapper });

    let caught: Error | undefined;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', grant: 4 });
      } catch (err) {
        caught = err as Error;
      }
    });

    expect(caught?.message).toBe(status === 404 ? m['errors.page_not_found']() : m['edit.grant_update_failed']());
    expect(putGrant).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(client.getQueryData<ReturnType<typeof seedPage>>(key)!.page.grant).toBe(1);
  });

  it('maps a network exception to the fixed message', async () => {
    putGrant.mockRejectedValue(new TypeError('ECONNRESET 10.1.2.3'));
    const { wrapper } = makeMutationContext();
    const { result } = renderHook(() => useSetPageGrant(), { wrapper });
    let caught: Error | undefined;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', grant: 4 });
      } catch (err) {
        caught = err as Error;
      }
    });
    expect(caught?.message).toBe(m['edit.grant_update_failed']());
    expect(putGrant).toHaveBeenCalledTimes(1);
  });

  it('still syncs the cache after the sending component unmounted', async () => {
    let finish: () => void = () => {};
    putGrant.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(okGrant(4, ['u1']));
        }),
    );
    const { client, invalidateSpy, wrapper } = makeMutationContext();
    const key = detail({ path: '/a' });
    client.setQueryData(key, seedPage());
    const { result, unmount } = renderHook(() => useSetPageGrant(), { wrapper });
    await act(async () => {
      void result.current.mutateAsync({ page_id: 'p1', grant: 4 }).catch(() => {});
    });
    await waitFor(() => expect(putGrant).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => finish());

    await waitFor(() => expect(client.getQueryData<ReturnType<typeof seedPage>>(key)!.page.grant).toBe(4));
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
  });
});

describe('useDeletePage — subpages invalidation (feature-user-page-subpages-tab)', () => {
  it('invalidates the subpages cache on success (a deleted page must drop out of the listing)', async () => {
    deletePage.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/trash/some-page', status: 'deleted' } }) });
    const { invalidateSpy, wrapper } = makeMutationContext();

    const { result } = renderHook(() => useDeletePage(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1' });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
  });
});

describe('useRevertDeletedPage — subpages invalidation (feature-user-page-subpages-tab)', () => {
  it('invalidates the subpages cache on success (a restored page reappears in the listing)', async () => {
    revertPage.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/some-page' } }) });
    const { invalidateSpy, wrapper } = makeMutationContext();

    const { result } = renderHook(() => useRevertDeletedPage(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1' });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
  });
});

describe('useRevertToRevision — artifact rejection (AC-AAG-7, C-6)', () => {
  const rejection = {
    error: {
      code: 'ARTIFACT_WRITE_REJECTED',
      reason: 'EXTERNAL_REFERENCE',
      ruleId: 'AI-R11',
      diagnosticCode: 'PAGE_LINK_RESERVED_ROUTE',
      message: 'fixed reserved-route guidance',
      target: 'a[href]',
    },
  };

  async function revertError(response: unknown): Promise<unknown> {
    revertToRevision.mockResolvedValue(response);
    const { wrapper } = makeMutationContext();
    const { result } = renderHook(() => useRevertToRevision(), { wrapper });
    let caught: unknown;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', revision_id: 'r1' });
      } catch (err) {
        caught = err;
      }
    });
    return caught;
  }

  it.each([
    ['en', 'Use MCP or CLI to retrieve the revision body'],
    ['ja', 'MCP または CLI でその版の本文を取得'],
  ] as const)('keeps the fixed reason and the MCP / CLI recovery guidance (%s)', async (locale, recovery) => {
    overwriteGetLocale(() => locale);
    const caught = await revertError({ ok: false, status: 400, json: async () => rejection });
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain(recovery);
    expect(message).toContain('fixed reserved-route guidance');
    expect(message).not.toBe('Failed to restore the page.');
  });

  it.each([
    ['en', 'Restoring this page requires edit permission (edit).'],
    ['ja', 'このページの版の復元には編集権限（edit）が必要です。'],
  ] as const)('explains a readable-but-not-editable refusal (%s)', async (locale, expected) => {
    overwriteGetLocale(() => locale);
    const body = { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user', details: { requiredLevel: 'edit' } } };
    const caught = await revertError({ ok: false, status: 403, json: async () => body });
    expect((caught as Error).message).toBe(expected);
  });

  it('falls back to the generic failure for an unknown 403 body', async () => {
    overwriteGetLocale(() => 'en');
    const caught = await revertError({ ok: false, status: 403, json: async () => ({ error: { code: 'SOMETHING_NEW', message: 'x' } }) });
    expect((caught as Error).message).toBe('Failed to restore the page.');
  });

  it('keeps the page-not-found message for a 404', async () => {
    overwriteGetLocale(() => 'en');
    const caught = await revertError({ ok: false, status: 404, json: async () => ({ error: { code: 'PAGE_NOT_FOUND', message: 'x' } }) });
    expect((caught as Error).message).not.toContain('fixed');
    expect((caught as Error).message).not.toContain('MCP');
  });

  it.each([
    ['another 400 code', { ok: false, status: 400, json: async () => ({ error: { code: 'VALIDATION_ERROR', message: 'bad' } }) }],
    ['an unreadable 400 body', { ok: false, status: 400, json: async () => Promise.reject(new Error('not json')) }],
    ['a 500', { ok: false, status: 500, json: async () => rejection }],
  ])('falls back to the generic revert failure for %s', async (_label, response) => {
    overwriteGetLocale(() => 'en');
    const caught = await revertError(response);
    expect((caught as Error).message).toBe('Failed to restore the page.');
  });

  it('invalidates page, list and history caches on success', async () => {
    revertToRevision.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/x' } }) });
    const { invalidateSpy, wrapper } = makeMutationContext();
    const { result } = renderHook(() => useRevertToRevision(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', revision_id: 'r1' });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageKeys.all)).toBe(true);
  });
});

describe('useRenamePage — 409 handling (RFC-0021 Phase 2c-2a)', () => {
  it('AC-16: a mid-move 409 is not reported as a revision conflict', async () => {
    // Both arrive as 409, and only one of them means "someone edited
    // underneath you". Reporting a page that is merely being moved with the
    // revision-conflict message would send the user off to reconcile an edit
    // conflict that does not exist.
    renamePage.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: 'PAGE_TRANSITION_IN_PROGRESS', message: 'server text' } }),
    });
    const { wrapper } = makeMutationContext();

    const { result } = renderHook(() => useRenamePage(), { wrapper });
    let caught: unknown;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', new_path: '/renamed' });
      } catch (err) {
        caught = err;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(PageRevisionConflictError);
  });

  it('AC-16: a reused idempotency key is likewise distinguished', async () => {
    renamePage.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: 'server text' } }),
    });
    const { wrapper } = makeMutationContext();

    const { result } = renderHook(() => useRenamePage(), { wrapper });
    let caught: unknown;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', new_path: '/renamed' });
      } catch (err) {
        caught = err;
      }
    });

    expect(caught).not.toBeInstanceOf(PageRevisionConflictError);
  });

  it('a stale revision_id still raises the revision conflict', async () => {
    renamePage.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: 'PAGE_REVISION_ERROR', message: 'server text' } }),
    });
    const { wrapper } = makeMutationContext();

    const { result } = renderHook(() => useRenamePage(), { wrapper });
    let caught: unknown;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', new_path: '/renamed' });
      } catch (err) {
        caught = err;
      }
    });

    expect(caught).toBeInstanceOf(PageRevisionConflictError);
  });
});

describe('useRenamePage — subpages invalidation via onSettled (feature-user-page-subpages-tab)', () => {
  it('invalidates the subpages cache on a clean success', async () => {
    renamePage.mockResolvedValue({ ok: true, json: async () => ({ page: { _id: 'p1', path: '/renamed' } }) });
    const { invalidateSpy, wrapper } = makeMutationContext();

    const { result } = renderHook(() => useRenamePage(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', new_path: '/renamed' });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
  });

  it('still invalidates the subpages cache when the subtree rename fails PARTWAY (structured 400, partial: true)', async () => {
    // `renameTree` has no transaction — a mid-way failure can leave some
    // pages already moved while the mutation itself rejects. `onSettled`
    // (not `onSuccess`) is what makes the Subpages tab refetch and converge
    // on that partially-moved membership even on this failure path.
    renamePage.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: { message: 'Some pages could not be moved', conflicts: [{ path: '/renamed/child', reasons: ['path_taken'] }], partial: true },
      }),
    });
    const { invalidateSpy, wrapper } = makeMutationContext();

    const { result } = renderHook(() => useRenamePage(), { wrapper });
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', new_path: '/renamed', include_descendants: true });
      } catch {
        // expected — the mutation rejects with RenameTreeConflictError
      }
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
  });
});

describe('useRenameSubtree — subpages invalidation via onSettled (feature-user-page-subpages-tab)', () => {
  it('invalidates the subpages cache on a clean success', async () => {
    renameSubtree.mockResolvedValue({ ok: true, json: async () => ({ renamed_count: 3 }) });
    const { invalidateSpy, wrapper } = makeMutationContext();

    const { result } = renderHook(() => useRenameSubtree(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ old_path: '/old', new_path: '/new' });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(renameSubtree).toHaveBeenCalledWith({
      json: { old_path: '/old', new_path: '/new' },
      header: { 'idempotency-key': expect.stringMatching(/^[0-9a-f]{32}$/), prefer: 'respond-async' },
    });
    expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
  });

  it('still invalidates the subpages cache when the subtree rename fails PARTWAY (structured 400, partial: true)', async () => {
    renameSubtree.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'Some pages could not be moved', conflicts: [{ path: '/new/child', reasons: ['path_taken'] }], partial: true } }),
    });
    const { invalidateSpy, wrapper } = makeMutationContext();

    const { result } = renderHook(() => useRenameSubtree(), { wrapper });
    await act(async () => {
      try {
        await result.current.mutateAsync({ old_path: '/old', new_path: '/new' });
      } catch {
        // expected — the mutation rejects with RenameTreeConflictError
      }
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(wasSubpagesInvalidated(invalidateSpy)).toBe(true);
    expect(wasQueryKeyInvalidated(invalidateSpy, pageHistoryKeys.all)).toBe(true);
  });
});

describe('path operations under page-level permissions (RFC-0026 E-4) — AC-12', () => {
  const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const keyOf = (fn: { mock: { calls: unknown[][] } }, index: number) =>
    (fn.mock.calls[index]?.[0] as { header: Record<string, string> }).header['idempotency-key'];

  it('a 202 is not a success: it throws HierarchyPendingError, drops no row, and the same body resent keeps the key', async () => {
    const { HierarchyPendingError } = await import('./use-page-mutations');
    deletePage.mockResolvedValueOnce(respond(202, { outcome: 'pending', operationId: 'op-1' }));
    deletePage.mockResolvedValueOnce(respond(200, { page: { _id: 'p1', path: '/trash/a' } }));
    const { invalidateSpy, wrapper } = makeMutationContext();
    const { result } = renderHook(() => useDeletePage(), { wrapper });

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1' });
      } catch (err) {
        caught = err;
      }
    });
    expect(caught).toBeInstanceOf(HierarchyPendingError);
    expect((caught as InstanceType<typeof HierarchyPendingError>).operationId).toBe('op-1');
    expect(wasQueryKeyInvalidated(invalidateSpy, PAGE_LIST_FAMILY_ROOT)).toBe(false);

    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1' });
    });
    expect(keyOf(deletePage, 1)).toBe(keyOf(deletePage, 0));
    expect(wasQueryKeyInvalidated(invalidateSpy, PAGE_LIST_FAMILY_ROOT)).toBe(true);
  });

  it('a changed confirmation is a new request with a new key, and a settled answer forgets the key', async () => {
    renamePage.mockResolvedValue(respond(200, { page: { _id: 'p1', path: '/b' } }));
    const { wrapper } = makeMutationContext();
    const { result } = renderHook(() => useRenamePage(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', new_path: '/b', previewToken: 'v1.a', scopeConfirmationDigest: 'd1' });
    });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', new_path: '/b', previewToken: 'v1.a', scopeConfirmationDigest: 'd2' });
    });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1', new_path: '/b', previewToken: 'v1.a', scopeConfirmationDigest: 'd2' });
    });
    expect(new Set([keyOf(renamePage, 0), keyOf(renamePage, 1), keyOf(renamePage, 2)]).size).toBe(3);
    expect((renamePage.mock.calls[1][0] as { json: Record<string, unknown> }).json).toEqual({
      page_id: 'p1',
      new_path: '/b',
      previewToken: 'v1.a',
      scopeConfirmationDigest: 'd2',
    });
  });

  it('an answer that never came back keeps the key for the same body', async () => {
    revertPage.mockRejectedValueOnce(new TypeError('network down'));
    revertPage.mockResolvedValueOnce(respond(200, { page: { _id: 'p1', path: '/a' } }));
    const { wrapper } = makeMutationContext();
    const { result } = renderHook(() => useRevertDeletedPage(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1' }).catch(() => undefined);
    });
    await act(async () => {
      await result.current.mutateAsync({ page_id: 'p1' });
    });
    expect(keyOf(revertPage, 1)).toBe(keyOf(revertPage, 0));
  });

  it.each([
    'PREVIEW_STALE',
    'HIERARCHY_CONFIRMATION_REQUIRED',
    'POLICY_CHOICE_REQUIRED',
    'DESTRUCTIVE_CONFIRMATION_REQUIRED',
  ])('a 409 %s asks for a new review instead of reporting an edit conflict', async (code) => {
    const { HierarchyReviewRequiredError } = await import('./use-page-mutations');
    renamePage.mockResolvedValue(respond(409, { error: { code, message: 'x' } }));
    const { wrapper } = makeMutationContext();
    const { result } = renderHook(() => useRenamePage(), { wrapper });
    let caught: unknown;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', new_path: '/b' });
      } catch (err) {
        caught = err;
      }
    });
    expect(caught).toBeInstanceOf(HierarchyReviewRequiredError);
    expect(caught).not.toBeInstanceOf(PageRevisionConflictError);
  });

  it('confirmationFieldsOf sends nothing for a legacy review, and the destructive confirmation only once acknowledged', async () => {
    const { confirmationFieldsOf } = await import('./use-page-mutations');
    const base = { sameScope: false, visiblePageCount: 1, visibleAnchorCount: 0, canExecute: true, allowedStrategies: [], effects: [] };
    expect(confirmationFieldsOf({ ...base, mode: 'legacy', previewToken: null, confirmation: {} })).toEqual({});
    const model = {
      ...base,
      mode: 'model' as const,
      previewToken: 'v1.t',
      confirmation: { scopeEffect: { digest: 's' }, destructive: { digest: 'd', reason: 'no-actionable-manager' as const } },
    };
    expect(confirmationFieldsOf(model, { strategy: 'adopt-destination' })).toEqual({
      previewToken: 'v1.t',
      scopeConfirmationDigest: 's',
      strategy: 'adopt-destination',
    });
    expect(confirmationFieldsOf(model, { destructiveAcknowledged: true })).toMatchObject({
      confirmDestructive: true,
      confirmationDigest: 'd',
      confirmationReason: 'no-actionable-manager',
    });
  });
});

describe('a move refused because it would make the top page non-public', () => {
  it("shows the localized reason, not the server's English message", async () => {
    const { m } = await import('@paraglide/messages.js');
    movePreview.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ error: { code: 'TOP_PAGE_GRANT_PUBLIC_ONLY', message: 'The top page is always public.' } }),
    });
    const { wrapper } = makeMutationContext();
    const { result } = renderHook(() => useMovePreview(), { wrapper });

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', new_path: '/' } as never);
      } catch (err) {
        caught = err;
      }
    });
    expect((caught as Error).message).toBe(m['errors.top_page_move_public_only']());
  });
});

describe('a move refused because the page would keep its own permissions at the top page', () => {
  it('shows the localized reason for the 409', async () => {
    const { m } = await import('@paraglide/messages.js');
    movePreview.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        error: { code: 'ROOT_PAGE_FOLLOWS_DEFAULT', message: 'The top page follows the wiki-wide default and cannot hold its own policy' },
      }),
    });
    const { wrapper } = makeMutationContext();
    const { result } = renderHook(() => useMovePreview(), { wrapper });

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.mutateAsync({ page_id: 'p1', new_path: '/' } as never);
      } catch (err) {
        caught = err;
      }
    });
    expect((caught as Error).message).toBe(m['edit.page_access.root_refused']());
  });
});
