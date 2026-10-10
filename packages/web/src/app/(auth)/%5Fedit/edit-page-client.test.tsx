import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { act, render, cleanup, screen, waitFor } from '@testing-library/react';

/**
 * RFC-0005 Phase 3 — the `_edit?path=X` create flow (`CreatePageEditor`).
 *
 * `CreatePageEditor` mounts a draft via `POST /pages/drafts` and then
 * `router.replace`s to `_edit?page_id=<pageId>`. These tests exercise
 * the four branches (201 / 409-own / 409-other / 400) by driving
 * `EditPageClient` with a `?path=` search param.
 *
 * The heavy editor + collab modules pulled in by the *update* branch
 * are mocked to keep this an isolated jsdom unit test — the create
 * branch never renders them, but they are imported at module scope.
 */

// --- next/navigation -------------------------------------------------
const { replace, back, searchParamsGet } = vi.hoisted(() => ({
  replace: vi.fn(),
  back: vi.fn(),
  searchParamsGet: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, back, push: vi.fn() }),
  useSearchParams: () => ({ get: searchParamsGet }),
}));

// --- drafts hooks ----------------------------------------------------
const { createDraftMutateAsync, draftsData } = vi.hoisted(() => ({
  createDraftMutateAsync: vi.fn(),
  draftsData: { value: { drafts: [] as { pageId: string; path: string }[] } },
}));
vi.mock('@/lib/use-drafts', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-drafts')>('@/lib/use-drafts');
  return {
    ...actual,
    useCreateDraft: () => ({ mutateAsync: createDraftMutateAsync, isPending: false }),
    useResumeDraftCreation: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useCancelDraftCreation: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useDrafts: () => ({ data: draftsData.value }),
  };
});

// --- auth ------------------------------------------------------------
const { authUser } = vi.hoisted(() => ({ authUser: { value: { id: 'me' } as { id: string } | null } }));
vi.mock('@/lib/use-auth', () => ({
  useAuth: () => ({ user: authUser.value }),
}));

// --- heavy editor / collab deps (only the update branch needs them) --
vi.mock('@/components/editor/collaborative-markdown-editor', () => ({
  CollaborativeMarkdownEditor: () => null,
  useCollabSession: () => ({ status: 'connecting', yText: null, awareness: null }),
}));
vi.mock('@/components/editor/markdown-editor', () => ({ MarkdownEditor: () => null }));
vi.mock('@/components/editor/markdown-preview', () => ({ MarkdownPreview: () => null }));
vi.mock('@/lib/use-page', () => ({ usePage: () => ({ page: null, isLoading: true, isError: false }) }));
vi.mock('@/lib/use-presence', () => ({ usePresence: () => undefined }));
// `usePageTitle` pulls in `useAppInfo` (`useQuery`); mock to a no-op so the
// test doesn't need a `QueryClientProvider`. Document-title behaviour is
// covered separately and not in scope for the create-flow tests here.
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: vi.fn() }));
// `UpdatePageEditor` mounts these unconditionally; the real hooks call
// `useQueryClient()` and would throw without a `QueryClientProvider`.
vi.mock('@/lib/use-page-mutations', () => ({
  useUpdatePage: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetPageGrant: () => ({ mutateAsync: vi.fn(), isPending: false }),
  PageRevisionConflictError: class extends Error {},
}));
// `UpdatePageEditor` calls `useQueryClient()` directly (post-save cache
// invalidation); stub it so the draft-editor branch doesn't need a real
// `QueryClientProvider`.
vi.mock('@tanstack/react-query', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-query')>('@tanstack/react-query');
  // One stable client: the access panel's request store is keyed by it.
  const client = new actual.QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...actual, useQueryClient: () => client };
});
// --- app info + the access panel's reads (the settings drawer) --------
const { useAppInfo, accessSummary } = vi.hoisted(() => ({ useAppInfo: vi.fn(), accessSummary: vi.fn() }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo, useLinkCardEnabled: () => true }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { pages: { ':pageId': { access: { summary: { $get: accessSummary }, policy: { $get: vi.fn() } } } } },
}));

import { fireEvent } from '@testing-library/react';
import { DraftPathConflictError } from '@/lib/use-drafts';
import { m } from '@paraglide/messages.js';
import { EditorSettingsDrawer, EditPageClient } from './edit-page-client';

beforeEach(() => {
  replace.mockReset();
  back.mockReset();
  searchParamsGet.mockReset();
  createDraftMutateAsync.mockReset();
  draftsData.value = { drafts: [] };
  authUser.value = { id: 'me' };
  // Default: `?path=/new/page`, no `page_id`.
  searchParamsGet.mockImplementation((key: string) => (key === 'path' ? '/new/page' : null));
});

afterEach(() => {
  cleanup();
});

/** Drives `createDraft.mutateAsync(input)` → resolved / rejected. */
function mutateResolvesWith(pageId: string) {
  createDraftMutateAsync.mockResolvedValue({ pageId });
}
function mutateRejectsWith(err: unknown) {
  createDraftMutateAsync.mockRejectedValue(err);
}

describe('CreatePageEditor (_edit?path=)', () => {
  it('201: creates a draft and replaces the URL with the page-id editor route', async () => {
    mutateResolvesWith('draft-1');
    render(<EditPageClient />);

    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    // The create flow seeds a path-derived H1 (editor-QoL): `/new/page`
    // has a non-date leaf, so the title is the leaf `page`.
    expect(createDraftMutateAsync).toHaveBeenCalledWith({ path: '/new/page', initialBody: '# page\n\n' });
    expect(replace).toHaveBeenCalledWith('/_edit?page_id=draft-1');
  });

  it('201: switches to the draft editor without depending on the URL re-render', async () => {
    // Regression: `CreatePageEditor` used to render `UpdatePageEditor`
    // only when `useSearchParams()` re-resolved to `?page_id=` after
    // the `router.replace`. A query-only navigation does not reliably
    // re-render `EditPageClient`, so the "preparing the editor" spinner
    // hung forever. The mode switch must now be driven by local state.
    // `useSearchParams` stays on `?path=` (the default mock) — the
    // editor must still appear.
    mutateResolvesWith('draft-1');
    render(<EditPageClient />);

    // `UpdatePageEditor` mounts → `usePage` (mocked `isLoading: true`)
    // → the page-loading spinner. The "preparing the editor" message
    // must be gone even though the search param never changed.
    await waitFor(() => expect(screen.queryByText(m['edit.loading_page']())).not.toBeNull());
    expect(screen.queryByText(m['edit.creating_draft']())).toBeNull();
  });

  it('409 own draft: looks the page id up from the drafts list and replaces to it', async () => {
    draftsData.value = { drafts: [{ pageId: 'existing-draft', path: '/new/page' }] };
    mutateRejectsWith(new DraftPathConflictError('taken', { id: 'me', username: 'me', displayName: 'Me' }));
    render(<EditPageClient />);

    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(replace).toHaveBeenCalledWith('/_edit?page_id=existing-draft');
  });

  it('409 own draft but not in the list: surfaces a recoverable error instead of replacing', async () => {
    draftsData.value = { drafts: [] };
    mutateRejectsWith(new DraftPathConflictError('taken', { id: 'me', username: 'me', displayName: 'Me' }));
    render(<EditPageClient />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeDefined());
    expect(replace).not.toHaveBeenCalled();
  });

  it("409 other user's draft: shows the contact-the-owner conflict message inline", async () => {
    mutateRejectsWith(new DraftPathConflictError('taken', { id: 'someone', username: 'alice', displayName: 'Alice' }));
    render(<EditPageClient />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeDefined());
    expect(replace).not.toHaveBeenCalled();
    // The conflict message interpolates the owner's display name + handle.
    expect(screen.getByRole('alert').textContent).toContain('Alice');
    expect(screen.getByRole('alert').textContent).toContain('alice');
  });

  it('400: shows the server error message inline', async () => {
    mutateRejectsWith(new Error('A published page already exists at this path'));
    render(<EditPageClient />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeDefined());
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('A published page already exists at this path');
  });

  it('POSTs one draft and still navigates under StrictMode double-invoked effects', async () => {
    mutateResolvesWith('draft-1');
    render(
      <StrictMode>
        <EditPageClient />
      </StrictMode>,
    );

    // StrictMode mounts → unmounts → remounts the effect. The
    // `draftPromiseRef` guard keeps the POST to exactly one, and the
    // remounted instance re-attaches to the same promise so the result
    // still drives navigation (regression: the result used to be
    // orphaned on the destroyed first-mount observer).
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/_edit?page_id=draft-1'));
    expect(createDraftMutateAsync).toHaveBeenCalledTimes(1);
  });
});

describe('U-4: 実 drawer を組み合わせ、既存/新規編集の legacy は GrantSelect と callback が動作、model/未取得/失敗は非表示で callback 未配線。access panel は model のときだけ。open ごとに app-info 再取得し成功を待つ', () => {
  const LEGACY_SUMMARY = { authorityMode: 'legacy', effectiveLevel: null, canManage: false, policyState: null, inheritedFrom: null, linkClaimantEnabled: null };
  const appInfoAnswering = (answers: Array<Promise<unknown>>) => {
    const refetch = vi.fn();
    for (const answer of answers) refetch.mockReturnValueOnce(answer);
    useAppInfo.mockReturnValue({ data: undefined, refetch });
    return refetch;
  };
  const openDrawer = () => fireEvent.click(screen.getByRole('button', { name: m['edit.page_settings']() }));
  const closeDrawer = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  const grantSelect = () => screen.queryByText(m['edit.grant_label']());

  beforeEach(() => {
    accessSummary.mockReset();
    accessSummary.mockResolvedValue({ status: 200, json: async () => LEGACY_SUMMARY });
  });

  it.each([
    ['an existing page', 'page-1'],
    ['a page not saved yet', null],
  ] as const)('legacy: %s shows the visibility selector wired to the callback, after that open read succeeded', async (_label, pageId) => {
    let release: (value: unknown) => void = () => undefined;
    const refetch = appInfoAnswering([new Promise((resolve) => (release = resolve))]);
    const onChangeGrant = vi.fn();
    render(<EditorSettingsDrawer pageId={pageId} pagePath="/p" grant={1} onChangeGrant={onChangeGrant} />);
    openDrawer();
    expect(refetch).toHaveBeenCalledTimes(1);
    // Until this open's read succeeds, nothing of the legacy selector is shown.
    expect(grantSelect()).toBeNull();
    release({ isSuccess: true, data: { authorityMode: 'legacy' } });
    await waitFor(() => expect(grantSelect()).not.toBeNull());
    // Under legacy the drawer offers no access panel, saved page or not.
    expect(screen.queryByText(m['edit.page_access.title']())).toBeNull();
    expect(screen.queryByText(m['edit.page_access.unsaved']())).toBeNull();
    Element.prototype.scrollIntoView ??= vi.fn();
    Element.prototype.hasPointerCapture ??= vi.fn(() => false);
    Element.prototype.releasePointerCapture ??= vi.fn();
    act(() => {
      screen.getByRole('combobox').click();
    });
    const options = screen.getAllByRole('option');
    act(() => {
      options[options.length - 1].click();
    });
    expect(onChangeGrant).toHaveBeenCalledWith(expect.any(Number));
  });

  it.each([
    ['model', Promise.resolve({ isSuccess: true, data: { authorityMode: 'model' } })],
    ['a failed read', Promise.resolve({ isSuccess: false, data: undefined })],
  ] as const)('%s: hides the selector and wires no callback', async (label, answer) => {
    appInfoAnswering([answer]);
    const onChangeGrant = vi.fn();
    render(<EditorSettingsDrawer pageId="page-1" pagePath="/p" grant={1} onChangeGrant={onChangeGrant} />);
    openDrawer();
    if (label === 'model') await waitFor(() => expect(screen.getByText(m['edit.page_access.policy_managed']())).toBeTruthy());
    else await act(async () => undefined);
    // The access panel comes only with a model answer; a failed read shows nothing of it.
    expect(screen.queryByText(m['edit.page_access.title']()) !== null).toBe(label === 'model');
    expect(grantSelect()).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(onChangeGrant).not.toHaveBeenCalled();
  });

  it('legacy: the top page `/` shows that it is always public instead of the selector, while a portal keeps the selector', async () => {
    appInfoAnswering([Promise.resolve({ isSuccess: true, data: { authorityMode: 'legacy' } })]);
    const onChangeGrant = vi.fn();
    const { unmount } = render(<EditorSettingsDrawer pageId="page-1" pagePath="/" grant={1} onChangeGrant={onChangeGrant} />);
    openDrawer();
    await waitFor(() => expect(screen.getByText(m['edit.grant_top_page_public']())).toBeTruthy());
    expect(grantSelect()).not.toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(onChangeGrant).not.toHaveBeenCalled();
    unmount();

    appInfoAnswering([Promise.resolve({ isSuccess: true, data: { authorityMode: 'legacy' } })]);
    render(<EditorSettingsDrawer pageId="page-2" pagePath="/portal/" grant={1} onChangeGrant={vi.fn()} />);
    openDrawer();
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());
    expect(screen.queryByText(m['edit.grant_top_page_public']())).toBeNull();
  });

  it('reads the authority again on every open and does not reuse the previous answer', async () => {
    let second: (value: unknown) => void = () => undefined;
    const refetch = appInfoAnswering([Promise.resolve({ isSuccess: true, data: { authorityMode: 'legacy' } }), new Promise((resolve) => (second = resolve))]);
    render(<EditorSettingsDrawer pageId="page-1" pagePath="/p" grant={1} onChangeGrant={vi.fn()} />);
    openDrawer();
    await waitFor(() => expect(grantSelect()).not.toBeNull());
    closeDrawer();
    await waitFor(() => expect(screen.queryByText(m['edit.page_settings_description']())).toBeNull());
    openDrawer();
    expect(refetch).toHaveBeenCalledTimes(2);
    expect(grantSelect()).toBeNull();
    second({ isSuccess: true, data: { authorityMode: 'model' } });
    await waitFor(() => expect(screen.getByText(m['edit.page_access.policy_managed']())).toBeTruthy());
    expect(grantSelect()).toBeNull();
  });
});
