import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactElement, type ReactNode, StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
const { authUser, authQuery, authRefetch } = vi.hoisted(() => ({
  authRefetch: vi.fn(),
  authUser: { value: { id: 'me' } as { id: string } | null },
  authQuery: { isVerifying: false, isVerificationError: false, signedIn: null as boolean | null },
}));
vi.mock('@/lib/use-auth', () => ({
  useAuth: () => ({
    user: authUser.value,
    isAuthenticated: authQuery.signedIn ?? authUser.value != null,
    isVerifying: authQuery.isVerifying,
    isVerificationError: authQuery.isVerificationError,
    refetch: authRefetch,
  }),
  authKeys: { all: ['auth'], me: () => ['auth', 'me'] },
}));

// --- heavy editor / collab deps (only the update branch needs them) --
// Each editor session's Y.Doc, in creation order, so a test can push a co-editor's (non-local) update into it.
// `sessionControl` drives the live session from a test, the way `useCollabDocument` would: a token swap (held while
// the document has text no capture kept and `holdExchange` says so; otherwise the dropped document is handed to
// `onBeforeDispose`; the new document starts unsynced and empty), a server stop (captured at once; a refused capture
// leaves the text unkept), and the first sync of the current document to the server's text.
const { collabDocs, sessionControl } = vi.hoisted(() => ({
  collabDocs: [] as import('yjs').Doc[],
  sessionControl: {
    swap: null as null | (() => 'swapped' | 'held'),
    stop: null as null | ((reason?: string) => 'kept' | 'refused'),
    syncTo: null as null | ((serverText: string, access?: { readonly: boolean }) => void),
  },
}));
vi.mock('@/components/editor/collaborative-markdown-editor', async () => {
  const { useEffect, useMemo, useRef, useState } = await import('react');
  const Y = await import('yjs');
  // Like the real editor: the Y.Text is mirrored up through `onYTextChange` at once (empty before sync) and on every
  // change, local or not; typing is a local Y transaction. The button drives the collab readonly flip.
  const CollaborativeMarkdownEditor = ({
    session,
    onYTextChange,
    onReadonlyChange,
  }: {
    session: { yText: import('yjs').Text | null } | null;
    onYTextChange?: (v: string) => void;
    onReadonlyChange?: (v: boolean) => void;
  }) => {
    const yText = session?.yText ?? null;
    const [text, setText] = useState('');
    useEffect(() => {
      if (!yText) return;
      const fire = () => {
        setText(yText.toString());
        onYTextChange?.(yText.toString());
      };
      fire();
      yText.observe(fire);
      return () => yText.unobserve(fire);
    }, [yText, onYTextChange]);
    return (
      <div>
        <textarea
          data-testid="body-mock"
          value={text}
          onChange={(e) => {
            const value = e.target.value;
            yText?.doc?.transact(() => {
              yText.delete(0, yText.length);
              yText.insert(0, value);
            });
          }}
        />
        <button type="button" data-testid="force-readonly" onClick={() => onReadonlyChange?.(true)} />
      </div>
    );
  };
  return {
    CollaborativeMarkdownEditor,
    useCollabSession: (
      pageId: string | null | undefined,
      options: {
        onBeforeDispose?: (pageId: string, text: string, reason: string, info: { locallyEdited: boolean }) => unknown;
        holdExchange?: (pageId: string) => boolean;
      } = {},
    ) => {
      const create = () => {
        const created = new Y.Doc();
        collabDocs.push(created);
        return created;
      };
      const [doc, setDoc] = useState(create);
      const [synced, setSynced] = useState(false);
      const [readonly, setReadonly] = useState(false);
      const [status, setStatus] = useState('connecting');
      const [stopped, setStopped] = useState<string | null>(null);
      const [uncapturedText, setUncapturedText] = useState(false);
      const optionsRef = useRef(options);
      useEffect(() => {
        optionsRef.current = options;
      });
      useEffect(() => {
        if (!pageId) return;
        let locallyEdited = false;
        let unkept = false;
        let captured = false;
        const markUnkept = (value: boolean) => {
          unkept = value;
          setUncapturedText(value);
        };
        const onTransaction = (transaction: import('yjs').Transaction) => {
          if (!transaction.local) return;
          locallyEdited = true;
          markUnkept(true);
        };
        const capture = (reason: string) => {
          const kept = optionsRef.current.onBeforeDispose?.(pageId, doc.getText('body').toString(), reason, { locallyEdited });
          captured = kept !== false;
          if (captured) markUnkept(false);
          return captured;
        };
        doc.on('afterTransaction', onTransaction);
        sessionControl.syncTo = (serverText: string, access = { readonly: false }) => {
          // A remote update, as SyncStep2 applies it: not a local transaction.
          const server = new Y.Doc();
          server.getText('body').insert(0, serverText);
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
          setReadonly(access.readonly);
          setStatus('connected');
          setSynced(true);
        };
        sessionControl.stop = (reason = 'epoch-changed') => {
          setStopped(reason);
          setSynced(false);
          setStatus('disconnected');
          return capture(reason) ? 'kept' : 'refused';
        };
        sessionControl.swap = () => {
          if (unkept && optionsRef.current.holdExchange?.(pageId)) return 'held';
          if (!captured) capture('token-swap');
          setStopped(null);
          setUncapturedText(false);
          setSynced(false);
          setDoc(create());
          return 'swapped';
        };
        return () => doc.off('afterTransaction', onTransaction);
      }, [doc, pageId]);
      return useMemo(
        () => ({
          status,
          yText: pageId ? doc.getText('body') : null,
          yUndoManager: null,
          awareness: null,
          synced,
          hasEverSynced: synced,
          authRecoveryExhausted: false,
          readonly: readonly || stopped !== null,
          stopped,
          uncapturedText,
          subscribeStateless: () => () => undefined,
          sendStateless: () => undefined,
          doc,
        }),
        [doc, pageId, status, synced, readonly, stopped, uncapturedText],
      );
    },
  };
});
// The real sonner `toast`, observed: the recovery prompt is shown through it.
const { toastCalls } = vi.hoisted(() => ({ toastCalls: [] as unknown[][] }));
vi.mock('sonner', async () => {
  const actual = await vi.importActual<typeof import('sonner')>('sonner');
  const toast = Object.assign((...args: Parameters<typeof actual.toast>) => {
    toastCalls.push(args);
    return actual.toast(...args);
  }, actual.toast);
  return { ...actual, toast };
});
vi.mock('@/components/editor/markdown-editor', () => ({ MarkdownEditor: () => null }));
vi.mock('@/components/editor/markdown-preview', () => ({ MarkdownPreview: () => null }));
// `usePage` is driven per test through `pageResults` (keyed by the `page_id` / `path` it is asked for).
const { usePage, pageResults, presenceMounts, presenceUnmounts } = vi.hoisted(() => {
  type PageResult = { page: unknown; isLoading: boolean; isError: boolean; error: Error | null; notFound: boolean; notGranted: boolean };
  const loading: PageResult = { page: null, isLoading: true, isError: false, error: null, notFound: false, notGranted: false };
  const pageResults = { byId: new Map<string, PageResult>(), byPath: new Map<string, PageResult>(), loading };
  return {
    pageResults,
    presenceMounts: { value: 0 },
    presenceUnmounts: { value: 0 },
    usePage: vi.fn((params: { page_id?: string; path?: string }) => {
      if (params.page_id) return pageResults.byId.get(params.page_id) ?? loading;
      if (params.path) return pageResults.byPath.get(params.path) ?? loading;
      return loading;
    }),
  };
});
vi.mock('@/lib/use-page', () => ({ usePage }));
// Mounted only by `MarkdownPageEditor`: counting it proves whether the editing stack started at all.
vi.mock('@/lib/use-presence', async () => {
  const { useEffect } = await import('react');
  return {
    usePresence: () => {
      useEffect(() => {
        presenceMounts.value += 1;
        return () => {
          presenceUnmounts.value += 1;
        };
      }, []);
      return { viewers: [] };
    },
  };
});
// `usePageTitle` pulls in `useAppInfo` (`useQuery`); mock to a no-op so the
// test doesn't need a `QueryClientProvider`. Document-title behaviour is
// covered separately and not in scope for the create-flow tests here.
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: vi.fn() }));
// `UpdatePageEditor` mounts these unconditionally; the real hooks call
// `useQueryClient()` and would throw without a `QueryClientProvider`.
// `useSetPageGrant` / `PAGE_GRANT_MUTATION_KEY` stay real so the grant controller runs end to end.
const { updateMutateAsync } = vi.hoisted(() => ({ updateMutateAsync: vi.fn() }));
vi.mock('@/lib/use-page-mutations', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
  return {
    ...actual,
    useUpdatePage: () => ({ mutateAsync: updateMutateAsync, isPending: false }),
  };
});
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
const { useAppInfo, accessSummary, putGrant } = vi.hoisted(() => ({ useAppInfo: vi.fn(), accessSummary: vi.fn(), putGrant: vi.fn() }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo, useLinkCardEnabled: () => true }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { pages: { grant: { $put: putGrant }, ':pageId': { access: { summary: { $get: accessSummary }, policy: { $get: vi.fn() } } } } },
}));

import { PageGrantEnum } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { Toaster, toast } from 'sonner';
import * as Y from 'yjs';
import { type NotifyPayload, setNotifyBackend } from '@/lib/notify';
import { levelLabel } from '@/lib/page-access-labels';
import { DraftPathConflictError } from '@/lib/use-drafts';
import type { PageGrantController } from '@/lib/use-page-grant-control';
import { notifyAuthTokenChange } from '@/lib/auth-token-store';
import { getEditorOwner } from '@/lib/editor-reauth-account';
import { mkAccessToken } from '@/lib/test-utils/mocks';
import { EditorSettingsDrawer, EditPageClient } from './edit-page-client';

/** The stored token the editor compares the confirmed user against. */
function signInAs(userId: string) {
  localStorage.setItem('accessToken', mkAccessToken(userId));
  notifyAuthTokenChange();
}

/** The editor reads the viewer's access level through react-query, so a render that may reach it needs a provider. */
function renderWithClient(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return { ...render(ui, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> }), client };
}

beforeEach(() => {
  useAppInfo.mockReset();
  useAppInfo.mockReturnValue({ data: undefined, refetch: vi.fn() });
  putGrant.mockReset();
  updateMutateAsync.mockReset();
  usePage.mockClear();
  pageResults.byId.clear();
  pageResults.byPath.clear();
  presenceMounts.value = 0;
  presenceUnmounts.value = 0;
  collabDocs.length = 0;
  replace.mockReset();
  back.mockReset();
  searchParamsGet.mockReset();
  createDraftMutateAsync.mockReset();
  draftsData.value = { drafts: [] };
  authUser.value = { id: 'me' };
  authQuery.isVerifying = false;
  authQuery.isVerificationError = false;
  authQuery.signedIn = null;
  localStorage.clear();
  signInAs('me');
  // Default: `?path=/new/page`, no `page_id`, and that path is free (an explicit 404).
  searchParamsGet.mockImplementation((key: string) => (key === 'path' ? '/new/page' : null));
  pageResults.byPath.set('/new/page', { page: null, isLoading: false, isError: false, error: null, notFound: true, notGranted: false });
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
    renderWithClient(<EditPageClient />);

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
    renderWithClient(<EditPageClient />);

    // `UpdatePageEditor` mounts → `usePage` (mocked `isLoading: true`)
    // → the page-loading spinner. The "preparing the editor" message
    // must be gone even though the search param never changed.
    await waitFor(() => expect(screen.queryByText(m['edit.loading_page']())).not.toBeNull());
    expect(screen.queryByText(m['edit.creating_draft']())).toBeNull();
  });

  it('409 own draft: looks the page id up from the drafts list and replaces to it', async () => {
    draftsData.value = { drafts: [{ pageId: 'existing-draft', path: '/new/page' }] };
    mutateRejectsWith(new DraftPathConflictError('taken', { id: 'me', username: 'me', displayName: 'Me' }));
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(replace).toHaveBeenCalledWith('/_edit?page_id=existing-draft');
  });

  it('409 own draft but not in the list: surfaces a recoverable error instead of replacing', async () => {
    draftsData.value = { drafts: [] };
    mutateRejectsWith(new DraftPathConflictError('taken', { id: 'me', username: 'me', displayName: 'Me' }));
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeDefined());
    expect(replace).not.toHaveBeenCalled();
  });

  it("409 other user's draft: shows the contact-the-owner conflict message inline", async () => {
    mutateRejectsWith(new DraftPathConflictError('taken', { id: 'someone', username: 'alice', displayName: 'Alice' }));
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeDefined());
    expect(replace).not.toHaveBeenCalled();
    // The conflict message interpolates the owner's display name + handle.
    expect(screen.getByRole('alert').textContent).toContain('Alice');
    expect(screen.getByRole('alert').textContent).toContain('alice');
  });

  it('409 deleted owner: shows the deleted-user message with no profile link', async () => {
    mutateRejectsWith(new DraftPathConflictError('taken', { id: 'gone', username: '', displayName: '', deleted: true }));
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeDefined());
    expect(screen.getByRole('alert').textContent).toContain(m['creating_pages.conflict_deleted_user']());
    expect(screen.getByRole('alert').querySelector('a')).toBeNull();
  });

  it('400: shows the server error message inline', async () => {
    mutateRejectsWith(new Error('A published page already exists at this path'));
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeDefined());
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('A published page already exists at this path');
  });

  it('POSTs one draft and still navigates under StrictMode double-invoked effects', async () => {
    mutateResolvesWith('draft-1');
    renderWithClient(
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

const makeController = (overrides: Partial<PageGrantController> = {}): PageGrantController => ({
  currentGrant: PageGrantEnum.PUBLIC,
  disabled: false,
  isSaving: false,
  error: null,
  confirmation: null,
  requestChange: vi.fn().mockResolvedValue(undefined),
  confirmChange: vi.fn().mockResolvedValue(undefined),
  cancelConfirmation: vi.fn(),
  ...overrides,
});

describe('U-4: 実 drawer を組み合わせ、legacy は GrantSelect と controller が動作、model/未取得/失敗は非表示。access panel は model のときだけ。open ごとに app-info 再取得し成功を待つ', () => {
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
    Element.prototype.scrollIntoView ??= vi.fn();
    Element.prototype.hasPointerCapture ??= vi.fn(() => false);
    Element.prototype.releasePointerCapture ??= vi.fn();
  });

  it.each([
    ['an existing page', 'page-1'],
    ['a page not saved yet', null],
  ] as const)('legacy: %s shows the visibility selector wired to the controller, after that open read succeeded', async (_label, pageId) => {
    let release: (value: unknown) => void = () => undefined;
    const refetch = appInfoAnswering([new Promise((resolve) => (release = resolve))]);
    const grantControl = makeController();
    render(<EditorSettingsDrawer pageId={pageId} pagePath="/p" grantControl={grantControl} />);
    openDrawer();
    expect(refetch).toHaveBeenCalledTimes(1);
    // Until this open's read succeeds, nothing of the legacy selector is shown.
    expect(grantSelect()).toBeNull();
    release({ isSuccess: true, data: { authorityMode: 'legacy' } });
    await waitFor(() => expect(grantSelect()).not.toBeNull());
    // Under legacy the drawer offers no access panel, saved page or not.
    expect(screen.queryByText(m['edit.page_access.title']())).toBeNull();
    expect(screen.queryByText(m['edit.page_access.unsaved']())).toBeNull();
    act(() => {
      screen.getByRole('combobox').click();
    });
    act(() => {
      screen.getByRole('option', { name: m['edit.grant_owner']() }).click();
    });
    expect(grantControl.requestChange).toHaveBeenCalledWith(PageGrantEnum.OWNER);
  });

  it.each([
    ['model', Promise.resolve({ isSuccess: true, data: { authorityMode: 'model' } })],
    ['a failed read', Promise.resolve({ isSuccess: false, data: undefined })],
  ] as const)('%s: hides the selector', async (label, answer) => {
    appInfoAnswering([answer]);
    const grantControl = makeController();
    render(<EditorSettingsDrawer pageId="page-1" pagePath="/p" grantControl={grantControl} />);
    openDrawer();
    if (label === 'model') await waitFor(() => expect(screen.getByText(m['edit.page_access.policy_managed']())).toBeTruthy());
    else await act(async () => undefined);
    // The access panel comes only with a model answer; a failed read shows nothing of it.
    expect(screen.queryByText(m['edit.page_access.title']()) !== null).toBe(label === 'model');
    expect(grantSelect()).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(grantControl.requestChange).not.toHaveBeenCalled();
  });

  it('legacy: the top page `/` shows that it is always public instead of the selector, while a portal keeps the selector', async () => {
    appInfoAnswering([Promise.resolve({ isSuccess: true, data: { authorityMode: 'legacy' } })]);
    const { unmount } = render(<EditorSettingsDrawer pageId="page-1" pagePath="/" grantControl={makeController()} />);
    openDrawer();
    await waitFor(() => expect(screen.getByText(m['edit.grant_top_page_public']())).toBeTruthy());
    expect(grantSelect()).not.toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    unmount();

    appInfoAnswering([Promise.resolve({ isSuccess: true, data: { authorityMode: 'legacy' } })]);
    render(<EditorSettingsDrawer pageId="page-2" pagePath="/portal/" grantControl={makeController()} />);
    openDrawer();
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());
    expect(screen.queryByText(m['edit.grant_top_page_public']())).toBeNull();
  });

  it('reads the authority again on every open and does not reuse the previous answer', async () => {
    let second: (value: unknown) => void = () => undefined;
    const refetch = appInfoAnswering([Promise.resolve({ isSuccess: true, data: { authorityMode: 'legacy' } }), new Promise((resolve) => (second = resolve))]);
    render(<EditorSettingsDrawer pageId="page-1" pagePath="/p" grantControl={makeController()} />);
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

  it('shows the specified-users confirmation from the controller, and closing the drawer discards the candidate', async () => {
    appInfoAnswering([Promise.resolve({ isSuccess: true, data: { authorityMode: 'legacy' } })]);
    const grantControl = makeController({
      currentGrant: PageGrantEnum.SPECIFIED,
      confirmation: { pageId: 'page-1', fromGrant: PageGrantEnum.SPECIFIED, toGrant: PageGrantEnum.PUBLIC },
    });
    render(<EditorSettingsDrawer pageId="page-1" pagePath="/p" grantControl={grantControl} />);
    openDrawer();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(m['edit.grant_specified_reset_description']());
    expect(grantControl.cancelConfirmation).not.toHaveBeenCalled();
    // The confirmation is modal; drop it, then close the drawer itself.
    fireEvent.click(screen.getByRole('button', { name: m['common.cancel']() }));
    expect(grantControl.cancelConfirmation).toHaveBeenCalledTimes(1);
    vi.mocked(grantControl.cancelConfirmation).mockClear();
    closeDrawer();
    await waitFor(() => expect(grantControl.cancelConfirmation).toHaveBeenCalled());
    expect(putGrant).not.toHaveBeenCalled();
  });
});

describe('grant from the editor drawer (real controller, real mutation)', () => {
  const editablePage = {
    page: {
      _id: 'page-1',
      path: '/team/doc',
      grant: PageGrantEnum.PUBLIC,
      revision: { _id: 'rev-1', path: '/team/doc', body: '# body', contentType: 'markdown' },
    },
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    notFound: false,
    notGranted: false,
  };
  const answering = (authorityMode: 'legacy' | 'model') => {
    const refetch = vi.fn().mockResolvedValue({ isSuccess: true, data: { authorityMode } });
    useAppInfo.mockReturnValue({ data: { authorityMode }, refetch });
    return refetch;
  };
  function Providers({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={useQueryClient()}>{children}</QueryClientProvider>;
  }
  const renderEditor = () => {
    searchParamsGet.mockImplementation((key: string) => (key === 'page_id' ? 'page-1' : null));
    pageResults.byId.set('page-1', editablePage);
    return render(<EditPageClient />, { wrapper: Providers });
  };
  const openDrawer = () => fireEvent.click(screen.getByRole('button', { name: m['edit.page_settings']() }));
  const pickOption = async (label: string) => {
    act(() => {
      screen.getByRole('combobox').click();
    });
    const option = await screen.findByRole('option', { name: label });
    act(() => {
      option.click();
    });
  };

  beforeEach(() => {
    Element.prototype.scrollIntoView ??= vi.fn();
    Element.prototype.hasPointerCapture ??= vi.fn(() => false);
    Element.prototype.releasePointerCapture ??= vi.fn();
  });

  it('legacy: opening needs no extra read, choosing sends exactly one PUT of page_id and grant', async () => {
    const refetch = answering('legacy');
    putGrant.mockResolvedValue({ ok: true, status: 200, json: async () => ({ page: { _id: 'page-1', grant: PageGrantEnum.RESTRICTED, grantedUsers: [] } }) });
    renderEditor();
    openDrawer();
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());
    expect(refetch).toHaveBeenCalledTimes(1);

    await pickOption(m['edit.grant_restricted']());

    await waitFor(() => expect(putGrant).toHaveBeenCalledTimes(1));
    expect(putGrant).toHaveBeenCalledWith({ json: { page_id: 'page-1', grant: PageGrantEnum.RESTRICTED } });
    // Opening and selecting never re-read the authority beyond the drawer's own open read.
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  const typeBody = (text: string) => {
    fireEvent.change(screen.getAllByTestId('body-mock')[0], { target: { value: text } });
  };
  const bodyText = () => (screen.getAllByTestId('body-mock')[0] as HTMLTextAreaElement).value;

  it('a failed PUT keeps the unsent body, shows the safe message, never invalidates, refetches or saves, and the next pick sends again', async () => {
    answering('legacy');
    putGrant.mockRejectedValueOnce(new Error('network down: secret detail'));
    putGrant.mockResolvedValue({ ok: true, status: 200, json: async () => ({ page: { _id: 'page-1', grant: PageGrantEnum.OWNER, grantedUsers: [] } }) });
    renderEditor();
    typeBody('unsent draft text');
    const queryClient = useQueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const refetch = vi.spyOn(queryClient, 'refetchQueries');
    const pageReads = usePage.mock.calls.length;
    openDrawer();
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());

    await pickOption(m['edit.grant_owner']());

    // The modal drawer hides the rest of the page from the accessibility tree, so look the message up by text.
    await screen.findByText(m['edit.grant_update_failed']());
    expect(screen.queryByText(/secret detail/)).toBeNull();
    expect(presenceUnmounts.value).toBe(0);
    expect(replace).not.toHaveBeenCalled();
    expect(bodyText()).toBe('unsent draft text');
    expect(invalidate).not.toHaveBeenCalled();
    expect(refetch).not.toHaveBeenCalled();
    // A re-render may call usePage again, but never for another page or path.
    for (const call of usePage.mock.calls.slice(pageReads)) expect(call[0]).toEqual({ page_id: 'page-1' });
    expect(updateMutateAsync).not.toHaveBeenCalled();

    await pickOption(m['edit.grant_owner']());
    await waitFor(() => expect(putGrant).toHaveBeenCalledTimes(2));
    invalidate.mockRestore();
    refetch.mockRestore();
  });

  it('a successful PUT sends only page_id and grant, keeps the unsent body and its feedback, and saves no body', async () => {
    answering('legacy');
    putGrant.mockResolvedValue({ ok: true, status: 200, json: async () => ({ page: { _id: 'page-1', grant: PageGrantEnum.OWNER, grantedUsers: [] } }) });
    renderEditor();
    typeBody('unsent draft text');
    openDrawer();
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());

    await pickOption(m['edit.grant_owner']());

    await waitFor(() => expect(putGrant).toHaveBeenCalledTimes(1));
    expect(putGrant).toHaveBeenCalledWith({ json: { page_id: 'page-1', grant: PageGrantEnum.OWNER } });
    expect(bodyText()).toBe('unsent draft text');
    expect(screen.queryByText(m['edit.grant_update_failed']())).toBeNull();
    expect(updateMutateAsync).not.toHaveBeenCalled();
    expect(presenceUnmounts.value).toBe(0);
    expect(replace).not.toHaveBeenCalled();
  });

  it('collab readonly does not block the legacy grant change: one PUT is still sent', async () => {
    answering('legacy');
    putGrant.mockResolvedValue({ ok: true, status: 200, json: async () => ({ page: { _id: 'page-1', grant: PageGrantEnum.RESTRICTED, grantedUsers: [] } }) });
    renderEditor();
    fireEvent.click(screen.getAllByTestId('force-readonly')[0]);
    await screen.findByText(m['edit.readonly_banner']());
    openDrawer();
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());

    await pickOption(m['edit.grant_restricted']());

    await waitFor(() => expect(putGrant).toHaveBeenCalledTimes(1));
    expect(putGrant).toHaveBeenCalledWith({ json: { page_id: 'page-1', grant: PageGrantEnum.RESTRICTED } });
  });

  it('keyboard: the drawer selector opens from the keyboard and choosing sends one PUT', async () => {
    answering('legacy');
    putGrant.mockResolvedValue({ ok: true, status: 200, json: async () => ({ page: { _id: 'page-1', grant: PageGrantEnum.RESTRICTED, grantedUsers: [] } }) });
    renderEditor();
    openDrawer();
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());

    const trigger = screen.getByRole('combobox');
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const option = await screen.findByRole('option', { name: m['edit.grant_restricted']() });
    fireEvent.keyDown(option, { key: 'Enter' });
    fireEvent.click(option);

    await waitFor(() => expect(putGrant).toHaveBeenCalledTimes(1));
  });

  it('model authority: no visibility selector is offered', async () => {
    answering('model');
    renderEditor();
    openDrawer();
    await waitFor(() => expect(screen.getByText(m['edit.page_access.policy_managed']())).toBeTruthy());
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(putGrant).not.toHaveBeenCalled();
  });
});

/**
 * artifact-edit-guard (R-4) — the route decides from the fetched page before
 * it mounts anything of the editing stack. `usePresence` is mounted only by
 * the Markdown editor child, so `presenceMounts` is the "did the editor
 * start" probe (the collab session, recovery buffer, session-reauth provider
 * and save mutation live in the same subtree).
 */
describe('EditPageClient — artifact guard (artifact-edit-guard)', () => {
  const found = (overrides: Record<string, unknown>) => ({
    page: {
      _id: 'page-1',
      path: '/team/some page',
      grant: 1,
      revision: { _id: 'rev-1', path: '/team/some page', body: '# body', contentType: 'markdown' },
      ...overrides,
    },
    isLoading: false,
    isError: false,
    error: null,
    notFound: false,
    notGranted: false,
  });
  const artifactPage = () => found({ revision: { _id: 'rev-a', path: '/team/some page', body: '<html></html>', contentType: 'artifact' } });
  const blockedTitle = () => m['edit.artifact_blocked_title']();
  const blockedBody = () => m['edit.artifact_blocked_body']();

  const renderEdit = () => renderWithClient(<EditPageClient />);

  const queryIs = (params: Record<string, string>) => searchParamsGet.mockImplementation((key: string) => params[key] ?? null);

  it('?page_id= of an artifact page: shows the notice with a way back derived from the fetched path, and starts nothing', () => {
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', artifactPage());
    renderEdit();

    expect(screen.getByText(blockedTitle())).toBeTruthy();
    expect(screen.getByText(blockedBody())).toBeTruthy();
    const back = screen.getByRole('link', { name: m['edit.back_to_page']() });
    expect(back.getAttribute('href')).toBe('/team/some+page');
    expect(presenceMounts.value).toBe(0);
    expect(createDraftMutateAsync).not.toHaveBeenCalled();
  });

  it('the notice carries the exact product wording', () => {
    expect(m['edit.artifact_blocked_body']({}, { locale: 'ja' })).toBe(
      'この編集画面では artifact を編集できません。本文の編集には CLI または MCP を使用してください。',
    );
    expect(m['edit.back_to_page']({}, { locale: 'ja' })).toBe('ページに戻る');
    expect(m['edit.artifact_blocked_body']({}, { locale: 'en' })).toBe('This editor cannot edit artifact pages. Use the CLI or MCP to edit the body.');
  });

  it('?path= of an existing artifact page: shows the same notice, never creates a draft, never starts the editor', () => {
    queryIs({ path: '/team/some page' });
    pageResults.byPath.set('/team/some page', artifactPage());
    renderEdit();

    expect(screen.getByText(blockedBody())).toBeTruthy();
    expect(screen.getByRole('link', { name: m['edit.back_to_page']() }).getAttribute('href')).toBe('/team/some+page');
    expect(createDraftMutateAsync).not.toHaveBeenCalled();
    expect(presenceMounts.value).toBe(0);
  });

  it.each([
    ['loading', { page: null, isLoading: true, isError: false, error: null, notFound: false, notGranted: false }],
    ['a 401 / network failure', { page: null, isLoading: false, isError: true, error: new Error('Failed to fetch page'), notFound: false, notGranted: false }],
    ['a 403', { page: null, isLoading: false, isError: false, error: null, notFound: false, notGranted: true }],
    ['a 404', { page: null, isLoading: false, isError: false, error: null, notFound: true, notGranted: false }],
  ])('?page_id= while %s: no editor, no presence, no draft POST', (_label, result) => {
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', result);
    renderEdit();

    expect(presenceMounts.value).toBe(0);
    expect(createDraftMutateAsync).not.toHaveBeenCalled();
    expect(screen.queryByText(blockedBody())).toBeNull();
  });

  it.each([
    ['loading', { page: null, isLoading: true, isError: false, error: null, notFound: false, notGranted: false }],
    ['a failure', { page: null, isLoading: false, isError: true, error: new Error('Failed to fetch page'), notFound: false, notGranted: false }],
    ['a 403', { page: null, isLoading: false, isError: false, error: null, notFound: false, notGranted: true }],
  ])('?path= while %s: waits or errors without POSTing a draft or starting the editor', (_label, result) => {
    queryIs({ path: '/team/some page' });
    pageResults.byPath.set('/team/some page', result);
    renderEdit();

    expect(createDraftMutateAsync).not.toHaveBeenCalled();
    expect(presenceMounts.value).toBe(0);
  });

  it('?path= that is free (explicit 404) still creates a draft, and a later page refetch does not swap the draft flow out', async () => {
    queryIs({ path: '/team/free' });
    pageResults.byPath.set('/team/free', { page: null, isLoading: false, isError: false, error: null, notFound: true, notGranted: false });
    mutateResolvesWith('draft-9');
    const view = renderEdit();

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/_edit?page_id=draft-9'));
    expect(createDraftMutateAsync).toHaveBeenCalledTimes(1);

    // The draft POST invalidates page queries; the path now resolves to the new draft. No remount, no second POST.
    pageResults.byPath.set('/team/free', found({ _id: 'draft-9', path: '/team/free' }));
    view.rerender(<EditPageClient />);
    expect(createDraftMutateAsync).toHaveBeenCalledTimes(1);
  });

  it('?path= of an existing Markdown page opens its editor instead of creating a draft', () => {
    queryIs({ path: '/team/some page' });
    pageResults.byPath.set('/team/some page', found({}));
    pageResults.byId.set('page-1', found({}));
    renderEdit();

    expect(createDraftMutateAsync).not.toHaveBeenCalled();
    expect(usePage).toHaveBeenCalledWith({ page_id: 'page-1' });
  });

  it('switching the query from a Markdown page to an artifact page discards the editor session', () => {
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found({}));
    pageResults.byId.set('page-2', found({ _id: 'page-2', revision: { _id: 'rev-a', path: '/x', body: '<html></html>', contentType: 'artifact' } }));
    const view = renderEdit();
    expect(presenceMounts.value).toBe(1);
    expect(presenceUnmounts.value).toBe(0);

    queryIs({ page_id: 'page-2' });
    view.rerender(<EditPageClient />);
    expect(presenceUnmounts.value).toBe(1);
    expect(screen.getByText(blockedBody())).toBeTruthy();
  });

  it('keeps the editor when a refetch of the loaded page fails, and shows the error only when nothing was loaded', () => {
    queryIs({ page_id: 'page-1' });
    const loaded = found({});
    pageResults.byId.set('page-1', loaded);
    const view = renderEdit();
    pageResults.byId.set('page-1', { ...loaded, isError: true, error: new Error('Failed to fetch page') });
    view.rerender(<EditPageClient />);
    expect(presenceUnmounts.value).toBe(0);
    expect(screen.queryByRole('alert')).toBeNull();

    pageResults.byId.set('page-1', { ...loaded, page: null, isError: true, error: new Error('Failed to fetch page') });
    view.unmount();
    renderEdit();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('switching between two Markdown pages remounts the editor (no state carried across ids)', () => {
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found({}));
    pageResults.byId.set('page-2', found({ _id: 'page-2' }));
    const view = renderEdit();
    expect(presenceMounts.value).toBe(1);

    queryIs({ page_id: 'page-2' });
    view.rerender(<EditPageClient />);
    expect(presenceUnmounts.value).toBe(1);
    expect(presenceMounts.value).toBe(2);
  });
});

describe('EditPageClient — a viewer known to be below edit is sent to the page view', () => {
  const PAGE = {
    _id: 'page-1',
    path: '/team/some page',
    grant: 1,
    revision: { _id: 'rev-1', path: '/team/some page', body: '# body', contentType: 'markdown' },
  };
  const found = (page: Record<string, unknown> = PAGE) => ({ page, isLoading: false, isError: false, error: null, notFound: false, notGranted: false });
  const modelSummary = (effectiveLevel: string) => ({
    authorityMode: 'model',
    effectiveLevel,
    canManage: effectiveLevel === 'manage',
    policyState: 'inherited',
    inheritedFrom: { kind: 'root', path: null },
    linkClaimantEnabled: false,
    ownPolicyAllowed: true,
  });
  const summaryAnswers = (status: number, body: unknown) => accessSummary.mockResolvedValue({ status, json: async () => body });
  const authority = (authorityMode: 'model' | 'legacy') => useAppInfo.mockReturnValue({ data: { authorityMode }, refetch: vi.fn() });
  const queryIs = (params: Record<string, string>) => searchParamsGet.mockImplementation((key: string) => params[key] ?? null);
  const toPageView = '/team/some+page';
  const notices: NotifyPayload[] = [];

  beforeEach(() => {
    accessSummary.mockReset();
    notices.length = 0;
    setNotifyBackend({ show: (payload) => notices.push(payload), dismiss: () => undefined });
  });
  afterEach(() => {
    setNotifyBackend(null);
  });

  /** A summary read the test answers when it chooses. */
  const summaryLater = () => {
    let answer: (body: unknown) => void = () => undefined;
    accessSummary.mockReturnValue(new Promise((resolve) => (answer = (body) => resolve({ status: 200, json: async () => body }))));
    return (body: unknown) => act(async () => answer(body));
  };
  /** Lets react-query deliver a settled read: it notifies its observers on a later macrotask. */
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

  it('a reader under model authority leaves the editor for the page view once, told why, and the editing stack stops', async () => {
    authority('model');
    summaryAnswers(200, modelSummary('read'));
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found());
    renderWithClient(
      <StrictMode>
        <EditPageClient />
      </StrictMode>,
    );

    await waitFor(() => expect(replace).toHaveBeenCalledWith(toPageView));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(notices.map((notice) => notice.message)).toEqual([m['edit.requires_level_redirect']({ level: levelLabel('edit') })]);
    expect(screen.queryByTestId('body-mock')).toBeNull();
    expect(presenceUnmounts.value).toBe(presenceMounts.value);
  });

  it('?path= of an existing page a reader opens is sent to the page view the same way', async () => {
    authority('model');
    summaryAnswers(200, modelSummary('comment'));
    queryIs({ path: '/team/some page' });
    pageResults.byPath.set('/team/some page', found());
    pageResults.byId.set('page-1', found());
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(replace).toHaveBeenCalledWith(toPageView));
    expect(createDraftMutateAsync).not.toHaveBeenCalled();
  });

  it('a reader opening an artifact page still sees the artifact notice, not a redirect', async () => {
    authority('model');
    summaryAnswers(200, modelSummary('read'));
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found({ ...PAGE, revision: { _id: 'rev-a', path: PAGE.path, body: '<html></html>', contentType: 'artifact' } }));
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(accessSummary).toHaveBeenCalled());
    await settle();
    expect(screen.getByText(m['edit.artifact_blocked_body']())).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it('an editor stays in the editor', async () => {
    authority('model');
    summaryAnswers(200, modelSummary('edit'));
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found());
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(accessSummary).toHaveBeenCalled());
    await settle();
    expect(screen.getAllByTestId('body-mock').length).toBeGreaterThan(0);
    expect(replace).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it.each([
    ['legacy authority', () => authority('legacy'), () => summaryAnswers(200, modelSummary('read'))],
    ['a failed summary read', () => authority('model'), () => summaryAnswers(500, {})],
    ['a summary still loading', () => authority('model'), () => accessSummary.mockReturnValue(new Promise(() => undefined))],
  ])('the level is not known under %s: the editor opens as before', async (_label, setAuthority, setSummary) => {
    setAuthority();
    setSummary();
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found());
    renderWithClient(<EditPageClient />);

    await settle();
    expect(screen.getAllByTestId('body-mock').length).toBeGreaterThan(0);
    expect(replace).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it('a summary that was still loading when the editor opened sends a reader away if nothing was typed yet', async () => {
    authority('model');
    const answer = summaryLater();
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found());
    renderWithClient(<EditPageClient />);
    expect(screen.getAllByTestId('body-mock').length).toBeGreaterThan(0);

    await answer(modelSummary('read'));
    await waitFor(() => expect(replace).toHaveBeenCalledWith(toPageView));
    expect(notices).toHaveLength(1);
  });

  it("a co-editor's unsaved text reaching the editor is not the viewer's edit: a reader is still sent away", async () => {
    authority('model');
    const answer = summaryLater();
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found());
    renderWithClient(<EditPageClient />);
    const remote = new Y.Doc();
    remote.getText('body').insert(0, 'a co-editor has not saved this');
    act(() => Y.applyUpdate(collabDocs[0], Y.encodeStateAsUpdate(remote)));
    expect(screen.getAllByTestId('body-mock')[0]).toHaveValue('a co-editor has not saved this');

    await answer(modelSummary('read'));
    await waitFor(() => expect(replace).toHaveBeenCalledWith(toPageView));
  });

  it('a reader who started typing before the level arrived keeps the editor', async () => {
    authority('model');
    const answer = summaryLater();
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found());
    renderWithClient(<EditPageClient />);
    fireEvent.change(screen.getAllByTestId('body-mock')[0], { target: { value: 'typed before the level arrived' } });

    await answer(modelSummary('read'));
    await settle();
    expect(screen.getAllByTestId('body-mock').length).toBeGreaterThan(0);
    expect(replace).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it('a level that drops to read on a later refetch, after the editor opened allowed, keeps the editor', async () => {
    authority('model');
    summaryAnswers(200, modelSummary('edit'));
    queryIs({ page_id: 'page-1' });
    pageResults.byId.set('page-1', found());
    const { client } = renderWithClient(<EditPageClient />);
    await waitFor(() => expect(accessSummary).toHaveBeenCalledTimes(1));
    await settle();

    summaryAnswers(200, modelSummary('read'));
    await act(async () => {
      await client.invalidateQueries();
    });
    await settle();
    expect(accessSummary).toHaveBeenCalledTimes(2);
    expect(screen.getAllByTestId('body-mock').length).toBeGreaterThan(0);
    expect(replace).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it('creating a page still opens the new draft in the editor', async () => {
    authority('model');
    summaryAnswers(200, modelSummary('manage'));
    queryIs({ path: '/team/free' });
    pageResults.byPath.set('/team/free', { page: null, isLoading: false, isError: false, error: null, notFound: true, notGranted: false });
    pageResults.byId.set('draft-9', found({ ...PAGE, _id: 'draft-9', path: '/team/free' }));
    mutateResolvesWith('draft-9');
    renderWithClient(<EditPageClient />);

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/_edit?page_id=draft-9'));
    await waitFor(() => expect(accessSummary).toHaveBeenCalled());
    await settle();
    expect(screen.getAllByTestId('body-mock').length).toBeGreaterThan(0);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([]);
  });
});

describe('EditPageClient — unsynced text across two token swaps (RBAC-WEB-001)', () => {
  const PAGE = {
    _id: 'page-swap',
    path: '/team/swap',
    grant: 1,
    revision: { _id: 'rev-1', path: '/team/swap', body: '', contentType: 'markdown' },
  };
  const KEY = 'crowi:collab-recovery:page-swap';
  type PromptOptions = {
    id: string;
    action: { onClick: (event: { preventDefault: () => void }) => void };
    cancel: { onClick: () => void };
    onDismiss: () => void;
  };
  const type = (value: string) => fireEvent.change(screen.getAllByTestId('body-mock')[0], { target: { value } });
  const swap = () => {
    let outcome: 'swapped' | 'held' | undefined;
    act(() => {
      outcome = sessionControl.swap?.();
    });
    return outcome;
  };
  const stop = (reason?: string) => {
    let outcome: 'kept' | 'refused' | undefined;
    act(() => {
      outcome = sessionControl.stop?.(reason);
    });
    return outcome;
  };
  const recoveryPrompts = () => toastCalls.filter(([message]) => message === m['collab.recovery_prompt']());
  /** Longer than sonner's delay between closing a toast and removing it by id. */
  const afterToastRemoval = () => act(() => new Promise((resolve) => setTimeout(resolve, 400)));
  const renderEditor = () =>
    renderWithClient(
      <>
        <EditPageClient />
        <Toaster />
      </>,
    );
  /**
   * Two token swaps with unsynced text fill both slots; with `syncEach` each new session first syncs to server text
   * that differs, so the copy is compared and offered. The third text stays in the live document.
   */
  const fillBothSlots = async ({ syncEach }: { syncEach: boolean }) => {
    await waitFor(() => expect(sessionControl.swap).not.toBeNull());
    type('first unsynced batch');
    expect(swap()).toBe('swapped');
    if (syncEach) act(() => sessionControl.syncTo?.('server text one'));
    type('second unsynced batch');
    expect(swap()).toBe('swapped');
    if (syncEach) act(() => sessionControl.syncTo?.('server text two'));
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toMatchObject({ text: 'first unsynced batch', retention: 'until-resolved' });
    expect(JSON.parse(window.localStorage.getItem(`${KEY}:next`)!)).toMatchObject({ text: 'second unsynced batch', retention: 'until-resolved' });
    type('third unsynced batch');
  };

  beforeEach(() => {
    window.localStorage.clear();
    signInAs('me');
    toastCalls.length = 0;
    sessionControl.swap = null;
    sessionControl.stop = null;
    sessionControl.syncTo = null;
    useAppInfo.mockReturnValue({ data: { authorityMode: 'legacy' }, refetch: vi.fn() });
    searchParamsGet.mockImplementation((key: string) => (key === 'page_id' ? 'page-swap' : null));
    pageResults.byId.set('page-swap', { page: PAGE, isLoading: false, isError: false, error: null, notFound: false, notGranted: false });
  });
  afterEach(() => {
    window.localStorage.clear();
  });

  it('keeps both texts, refuses a third at a stop and holds the exchange; discarding the first prompt shows the second one on screen', async () => {
    renderEditor();
    await fillBothSlots({ syncEach: true });
    // Offered once the next session synced to different text.
    await waitFor(() => expect(screen.getByText(m['collab.recovery_prompt']())).toBeTruthy());

    // The server stops the session: the capture is refused, the dialog says why Reload is disabled, the exchange waits.
    expect(stop()).toBe('refused');
    await waitFor(() => expect(screen.getByText(m['collab.recovery_text_not_kept']())).toBeTruthy());
    expect(swap()).toBe('held');
    expect(collabDocs[collabDocs.length - 1].getText('body').toString()).toBe('third unsynced batch');

    // Discard the first copy from the rendered prompt: the second copy's prompt must stay on screen past the removal
    // of the closed one.
    fireEvent.click(screen.getByRole('button', { name: m['collab.recovery_dismiss']() }));
    await afterToastRemoval();
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toMatchObject({ text: 'second unsynced batch' });
    expect(screen.getAllByText(m['collab.recovery_prompt']())).toHaveLength(1);
    expect(screen.queryByText(m['collab.recovery_text_not_kept']())).toBeNull();

    // A slot is free: the exchange goes ahead and the third text is kept.
    expect(swap()).toBe('swapped');
    expect(JSON.parse(window.localStorage.getItem(`${KEY}:next`)!)).toMatchObject({ text: 'third unsynced batch' });
  });

  it('while the document cannot sync the prompt stays reachable: Restore keeps it open, a swipe brings it back, Dismiss frees a slot', async () => {
    renderEditor();
    // No session ever syncs: with both slots taken the copies are offered anyway.
    await fillBothSlots({ syncEach: false });
    expect(stop()).toBe('refused');
    expect(swap()).toBe('held');
    await waitFor(() => expect(recoveryPrompts()).toHaveLength(1));
    // Restore before any sync: the prompt stays open.
    fireEvent.click(screen.getByRole('button', { name: m['collab.recovery_restore']() }));
    await afterToastRemoval();
    expect(screen.getByText(m['collab.recovery_prompt']())).toBeTruthy();
    // Closing it (as a swipe does) answers nothing: it comes back.
    const [, prompt] = recoveryPrompts()[0] as [unknown, PromptOptions];
    act(() => {
      toast.dismiss(prompt.id);
    });
    await waitFor(() => expect(recoveryPrompts()).toHaveLength(2));
    await afterToastRemoval();
    fireEvent.click(screen.getByRole('button', { name: m['collab.recovery_dismiss']() }));
    expect(swap()).toBe('swapped');
    expect(JSON.parse(window.localStorage.getItem(`${KEY}:next`)!)).toMatchObject({ text: 'third unsynced batch' });
  });

  it('ordinary reconnects whose text the new session syncs to take no slot, so repeated ones never hold the exchange', async () => {
    renderEditor();
    await waitFor(() => expect(sessionControl.swap).not.toBeNull());
    for (const text of ['first edit', 'second edit', 'third edit']) {
      type(text);
      // Every exchange keeps the full text, whatever was acknowledged...
      expect(swap()).toBe('swapped');
      expect(JSON.parse(window.localStorage.getItem(KEY)!)).toMatchObject({ text, retention: 'until-resolved' });
      // ...and drops it when the new session syncs to the same text.
      act(() => sessionControl.syncTo?.(text));
      await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull());
    }
    expect(recoveryPrompts()).toHaveLength(0);
  });

  it('a kept copy that differs from what the new session syncs to is offered after the sync', async () => {
    renderEditor();
    await waitFor(() => expect(sessionControl.swap).not.toBeNull());
    type('edit the server never got');
    expect(swap()).toBe('swapped');
    // Not offered before the comparison.
    expect(recoveryPrompts()).toHaveLength(0);
    act(() => sessionControl.syncTo?.('older server text'));
    await waitFor(() => expect(screen.getByText(m['collab.recovery_prompt']())).toBeTruthy());
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toMatchObject({ text: 'edit the server never got' });
  });

  it("closing the prompt of an earlier visit's snapshot dismisses it, and the pending copy behind it is offered next", async () => {
    window.localStorage.setItem(KEY, JSON.stringify({ text: 'kept copy', savedAt: 1, retention: 'until-resolved' }));
    window.localStorage.setItem(`${KEY}:latest`, JSON.stringify({ text: 'left behind', savedAt: 2 }));
    renderEditor();
    await waitFor(() => expect(sessionControl.syncTo).not.toBeNull());
    act(() => sessionControl.syncTo?.('server text'));
    await waitFor(() => expect(recoveryPrompts()).toHaveLength(1));
    const [, prompt] = recoveryPrompts()[0] as [unknown, PromptOptions];
    act(() => {
      toast.dismiss(prompt.id);
    });
    await waitFor(() => expect(window.localStorage.getItem(`${KEY}:latest`)).toBeNull());
    await waitFor(() => expect(recoveryPrompts()).toHaveLength(2));
    await afterToastRemoval();
    expect(screen.getAllByText(m['collab.recovery_prompt']())).toHaveLength(1);
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toMatchObject({ text: 'kept copy' });
  });

  it('a rebuilt document the user never typed into is not captured', async () => {
    renderEditor();
    await waitFor(() => expect(sessionControl.swap).not.toBeNull());
    type('typed in the first document');
    expect(swap()).toBe('swapped');
    // Nothing typed into the second document: its teardown takes no slot.
    expect(swap()).toBe('swapped');
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toMatchObject({ text: 'typed in the first document' });
    expect(window.localStorage.getItem(`${KEY}:next`)).toBeNull();
  });

  describe('a session that ends while typing offers the unsaved text', () => {
    const keptText = () => (screen.queryByLabelText(m['collab.recovery_copy_label']()) as HTMLTextAreaElement | null)?.value;
    const start = async (access?: { readonly: boolean }) => {
      renderEditor();
      await waitFor(() => expect(sessionControl.syncTo).not.toBeNull());
      act(() => sessionControl.syncTo?.('saved', access));
    };

    it('access lowered to read: the text stays on offer although the readonly session syncs to that same text', async () => {
      await start();
      type('saved and typed');
      stop('revoked');
      expect(keptText()).toBe('saved and typed');
      swap();
      act(() => sessionControl.syncTo?.('saved and typed', { readonly: true }));
      expect(screen.getByText(m['collab.stopped_revoked_title']())).toBeDefined();
      expect(keptText()).toBe('saved and typed');
      expect(recoveryPrompts()).toHaveLength(0);
    });

    describe('after a reconnect brought the typed text back from the server, with nothing typed since', () => {
      const reconnect = async () => {
        await start();
        type('saved and typed');
        swap();
        act(() => sessionControl.syncTo?.('saved and typed'));
        swap();
        act(() => sessionControl.syncTo?.('saved and typed'));
        expect(window.localStorage.getItem(KEY)).toBeNull();
      };

      it.each(['revoked', 'unavailable', 'epoch-changed', 'force-reload'])('%s: the text is offered', async (reason) => {
        await reconnect();
        stop(reason);
        expect(JSON.parse(window.localStorage.getItem(KEY)!)).toMatchObject({ text: 'saved and typed', retention: 'until-resolved' });
      });

      it('a readonly reconnect: the text is offered', async () => {
        await reconnect();
        swap();
        act(() => sessionControl.syncTo?.('saved and typed', { readonly: true }));
        expect(keptText()).toBe('saved and typed');
      });
    });

    it('access lowered while the connection was down: the reconnect is readonly, and the text is offered in the dialog', async () => {
      await start();
      type('saved and typed');
      swap();
      act(() => sessionControl.syncTo?.('saved', { readonly: true }));
      expect(screen.getByText(m['collab.stopped_readonly_title']())).toBeDefined();
      expect(keptText()).toBe('saved and typed');
      expect(recoveryPrompts()).toHaveLength(0);
    });

    it.each([
      ['epoch-changed', 'collab.stopped_changed_title'],
      ['unavailable', 'collab.stopped_unavailable_title'],
    ] as const)('%s: the text is offered', async (reason, title) => {
      await start();
      type('saved and typed');
      stop(reason);
      expect(screen.getByText(m[title]())).toBeDefined();
      expect(keptText()).toBe('saved and typed');
    });

    it.each(['revoked', 'epoch-changed', 'unavailable'])('%s with nothing typed: the dialog offers no copy', async (reason) => {
      await start();
      stop(reason);
      expect(screen.getByRole('alertdialog')).toBeDefined();
      expect(keptText()).toBeUndefined();
    });

    it('the connection closed by a stop is not reported as offline: nothing will sync any more', async () => {
      await start();
      type('saved and typed');
      stop('unavailable');
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(screen.queryByText(m['edit.connection_offline']())).toBeNull();
    });

    it('a readonly reconnect with nothing typed opens no dialog', async () => {
      await start();
      swap();
      act(() => sessionControl.syncTo?.('saved', { readonly: true }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });

    it('the readonly banner names a lost permission, and only an unknown reason lists the possible ones', async () => {
      await start({ readonly: true });
      fireEvent.click(screen.getAllByTestId('force-readonly')[0]);
      expect(screen.getByText(m['edit.readonly_banner']())).toBeDefined();
      stop('revoked');
      expect(screen.getByText(m['edit.readonly_banner_revoked']())).toBeDefined();
      swap();
      act(() => sessionControl.syncTo?.('saved', { readonly: true }));
      expect(screen.getByText(m['edit.readonly_banner_revoked']())).toBeDefined();
      expect(screen.queryByText(m['edit.readonly_banner']())).toBeNull();
    });
  });

  it('publishes the height of the bottom bar for the toasts while the editor is open, and takes it back after', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(61);
    try {
      const { unmount } = renderEditor();
      await waitFor(() => expect(document.documentElement.style.getPropertyValue('--crowi-bottom-bar-height')).toBe('61px'));
      unmount();
      expect(document.documentElement.style.getPropertyValue('--crowi-bottom-bar-height')).toBe('');
    } finally {
      height.mockRestore();
    }
  });
});

describe('EditPageClient — the account the editor is opened for', () => {
  const found = (id: string) => ({
    page: { _id: id, path: `/team/${id}`, grant: 1, revision: { _id: `rev-${id}`, path: `/team/${id}`, body: '# body', contentType: 'markdown' } },
    isLoading: false,
    isError: false,
    error: null,
    notFound: false,
    notGranted: false,
  });
  const openPage = (id: string) => searchParamsGet.mockImplementation((key: string) => (key === 'page_id' ? id : null));
  const otherTabSignsIn = (userId: string) =>
    act(() => {
      localStorage.setItem('accessToken', mkAccessToken(userId));
      window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken', newValue: localStorage.getItem('accessToken') }));
    });
  const editor = () => screen.queryAllByTestId('body-mock');

  beforeEach(() => {
    pageResults.byId.set('page-1', found('page-1'));
    pageResults.byId.set('page-2', found('page-2'));
    openPage('page-1');
  });

  it('starts nothing until the user is confirmed, then pins that account and keeps the body through auth changes', () => {
    authUser.value = null;
    authQuery.signedIn = true;
    authQuery.isVerifying = true;
    const view = renderWithClient(<EditPageClient />);
    expect(usePage).not.toHaveBeenCalled();
    expect(presenceMounts.value).toBe(0);
    expect(getEditorOwner()).toBeUndefined();

    authUser.value = { id: 'me' };
    authQuery.isVerifying = false;
    view.rerender(<EditPageClient />);
    expect(getEditorOwner()).toBe('me');
    expect(editor().length).toBeGreaterThan(0);

    authUser.value = null;
    authQuery.signedIn = false;
    otherTabSignsIn('other');
    view.rerender(<EditPageClient />);
    expect(editor().length).toBeGreaterThan(0);
    expect(getEditorOwner()).toBe('me');
  });

  it('waits for the new account to be confirmed after a direct move to another page', async () => {
    const view = renderWithClient(<EditPageClient />);
    expect(getEditorOwner()).toBe('me');
    // Like the real one, the reset settles only once `/auth/me` has answered; here the test plays that answer.
    const resetSpy = vi.spyOn(useQueryClient(), 'resetQueries').mockImplementation(() => new Promise<void>(() => undefined));

    otherTabSignsIn('b');
    openPage('page-2');
    usePage.mockClear();
    view.rerender(<EditPageClient />);

    // The cached user is still the previous one: nothing starts, and the cache is re-checked.
    expect(editor()).toHaveLength(0);
    expect(usePage).not.toHaveBeenCalled();
    expect(getEditorOwner()).toBeUndefined();
    await waitFor(() => expect(resetSpy).toHaveBeenCalledWith({ queryKey: ['auth', 'me'] }));

    // Yet another account signs in while B is being confirmed.
    otherTabSignsIn('c');
    authUser.value = { id: 'b' };
    view.rerender(<EditPageClient />);
    expect(usePage).not.toHaveBeenCalled();
    expect(getEditorOwner()).toBeUndefined();

    authUser.value = { id: 'c' };
    view.rerender(<EditPageClient />);
    expect(getEditorOwner()).toBe('c');
    expect(editor().length).toBeGreaterThan(0);
    resetSpy.mockRestore();
  });

  it('offers a retry when the account could not be fetched, and opens the editor once it is', () => {
    authRefetch.mockReset();
    authUser.value = null;
    authQuery.signedIn = true;
    authQuery.isVerificationError = true;
    const view = renderWithClient(<EditPageClient />);

    expect(screen.getByText(m['edit.account_load_failed']())).toBeTruthy();
    expect(screen.queryByText(m['edit.reauth_owner_unknown']())).toBeNull();
    expect(usePage).not.toHaveBeenCalled();
    expect(getEditorOwner()).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: m['common.retry']() }));
    expect(authRefetch).toHaveBeenCalledTimes(1);

    authUser.value = { id: 'me' };
    authQuery.isVerificationError = false;
    view.rerender(<EditPageClient />);
    expect(screen.queryByText(m['edit.account_load_failed']())).toBeNull();
    expect(getEditorOwner()).toBe('me');
    expect(editor().length).toBeGreaterThan(0);
  });

  const expectOnlyDiscard = () => {
    expect(screen.getByText(m['edit.reauth_owner_unknown']())).toBeTruthy();
    expect(usePage).not.toHaveBeenCalled();
    expect(presenceMounts.value).toBe(0);
    expect(getEditorOwner()).toBeNull();
  };

  it('offers only to discard when the re-checked account is still someone else', async () => {
    const resetSpy = vi.spyOn(useQueryClient(), 'resetQueries').mockResolvedValue(undefined);
    signInAs('other');
    renderWithClient(<EditPageClient />);
    await waitFor(expectOnlyDiscard);
    resetSpy.mockRestore();
  });

  it('offers only to discard when the stored token names nobody', () => {
    localStorage.setItem('accessToken', 'unreadable');
    notifyAuthTokenChange();
    renderWithClient(<EditPageClient />);
    expectOnlyDiscard();
  });
});
