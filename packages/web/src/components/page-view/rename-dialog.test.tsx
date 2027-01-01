import { MOVE_TOO_MANY_PAGES_MESSAGE, type MovePagePreviewRequest, type MovePreview, type PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as renderBare, screen, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RenamePageResult, type RenamePageVariables, RenameTreeConflictError } from '@/lib/use-page-mutations';

const { mutateAsync, previewAsync, replace, usePageList, useMovePreview, useRenamePage, useRenameSubtree, progressGet, notifyInfo, notifyError } = vi.hoisted(
  () => ({
    notifyError: vi.fn(),
    progressGet: vi.fn(),
    notifyInfo: vi.fn(),
    mutateAsync: vi.fn<(variables: RenamePageVariables) => Promise<RenamePageResult>>(),
    previewAsync: vi.fn<(variables: MovePagePreviewRequest) => Promise<MovePreview>>(),
    replace: vi.fn(),
    usePageList: vi.fn(),
    useMovePreview: vi.fn(),
    useRenamePage: vi.fn(),
    useRenameSubtree: vi.fn(),
  }),
);

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
vi.mock('@/lib/notify', () => ({ notify: { info: notifyInfo, error: notifyError } }));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/lib/api-client', () => ({ apiClient: { pages: { 'access-operations': { ':operationId': { $get: progressGet } } } } }));
vi.mock('@/lib/use-page-list', () => ({ usePageList }));
vi.mock('@/lib/use-page-mutations', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
  return { ...actual, useMovePreview, useRenamePage, useRenameSubtree };
});

import { renderMdastToReactNode } from '@/components/editor/render-mdast';
import { RenameDialog, RESEND_DELAY_MS } from './rename-dialog';

let client = new QueryClient();
const render = (ui: ReactElement) => renderBare(ui, { wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children) });

const page = {
  _id: 'page-1',
  path: '/docs/original',
  revision: { _id: 'revision-1', path: '/docs/original', body: 'body', format: 'markdown', createdAt: '2026-08-20T00:00:00.000Z' },
  creator: null,
  lastUpdateUser: null,
  commentCount: 0,
  createdAt: '2026-08-20T00:00:00.000Z',
  updatedAt: '2026-08-20T00:00:00.000Z',
  likerCount: 0,
  seenUsersCount: 0,
} as PageWithRevision;

const legacyPreview: MovePreview = {
  mode: 'legacy',
  sameScope: true,
  visiblePageCount: 1,
  visibleAnchorCount: 0,
  canExecute: true,
  allowedStrategies: [],
  previewToken: null,
  effects: [],
  confirmation: {},
};

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  window.localStorage.clear();
  progressGet.mockReset();
  notifyInfo.mockReset();
  notifyError.mockReset();
  replace.mockReset();
  mutateAsync.mockReset();
  previewAsync.mockReset();
  mutateAsync.mockResolvedValue({ page: { ...page, path: '/docs/renamed' }, renamedCount: 1 });
  previewAsync.mockResolvedValue(legacyPreview);
  useMovePreview.mockReturnValue({ mutateAsync: previewAsync, isPending: false });
  useRenamePage.mockReturnValue({ mutateAsync, isPending: false });
  useRenameSubtree.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  usePageList.mockReturnValue({ data: { pages: [] } });
});

describe('RenameDialog', () => {
  it('reviews each rename first and, for a legacy review, executes it with the same move and no confirmation fields', async () => {
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));

    expect(previewAsync).toHaveBeenCalledWith({ page_id: 'page-1', new_path: '/docs/renamed', include_descendants: false, create_redirect: true });
    const sent = mutateAsync.mock.calls[0][0];
    expect(sent).toMatchObject({ page_id: 'page-1', new_path: '/docs/renamed', create_redirect: true, include_descendants: false });
    expect(Object.keys(sent).filter((key) => /preview|confirm|strategy|idempotency/i.test(key))).toEqual([]);
    expect(screen.queryByTestId('hierarchy-review')).toBeNull();
    await waitFor(() => expect(replace).toHaveBeenCalled());
  });

  it('a model review into another scope stops for the strategy, reviews again with it, and executes with the token and confirmation', async () => {
    const unchosen: MovePreview = {
      ...legacyPreview,
      mode: 'model',
      sameScope: false,
      canExecute: false,
      allowedStrategies: [
        { strategy: 'adopt-destination', allowed: true, reason: null },
        { strategy: 'keep-original', allowed: true, reason: null },
      ],
      previewToken: null,
      effects: [{ kind: 'destination-absorption', visiblePageCount: 2 }],
    };
    const chosen: MovePreview = { ...unchosen, canExecute: true, previewToken: 'v1.token', confirmation: { scopeEffect: { digest: 'scope-digest' } } };
    previewAsync.mockResolvedValueOnce(unchosen).mockResolvedValueOnce(chosen);
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    const submit = screen.getByRole('button', { name: m['page.rename.submit']() });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.getByTestId('hierarchy-review')).toBeTruthy());
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByLabelText(m['page.hierarchy.strategy_adopt']())).toBeTruthy();
    expect(screen.getByLabelText(m['page.hierarchy.strategy_keep']())).toBeTruthy();

    fireEvent.click(screen.getByLabelText(m['page.hierarchy.strategy_adopt']()));
    await waitFor(() => expect(previewAsync).toHaveBeenCalledTimes(2));
    expect(previewAsync.mock.calls[1][0]).toMatchObject({ strategy: 'adopt-destination' });
    fireEvent.click(submit);
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ strategy: 'adopt-destination', previewToken: 'v1.token', scopeConfirmationDigest: 'scope-digest' });
  });

  it('a move into another scope that adopts the destination names who loses access and what the pages left behind follow', async () => {
    const strategies: MovePreview['allowedStrategies'] = [
      { strategy: 'adopt-destination', allowed: true, reason: null },
      { strategy: 'keep-original', allowed: true, reason: null },
    ];
    const unchosen: MovePreview = {
      ...legacyPreview,
      mode: 'model',
      sameScope: false,
      canExecute: false,
      visibleAnchorCount: 1,
      allowedStrategies: strategies,
    };
    const adopted: MovePreview = {
      ...unchosen,
      canExecute: true,
      visiblePageCount: 3,
      previewToken: 'v1.adopt',
      effects: [
        { kind: 'source-remainder', visiblePageCount: 2 },
        { kind: 'destination-absorption', visiblePageCount: 0 },
        { kind: 'restore-self', visiblePageCount: 0 },
        { kind: 'flatten', visiblePageCount: 1 },
      ],
      confirmation: { scopeEffect: { digest: 'adopt-digest' } },
    };
    previewAsync.mockResolvedValueOnce(unchosen).mockResolvedValueOnce(adopted);
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/eng/renamed' } });
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));
    await waitFor(() => expect(screen.getByText(m['page.hierarchy.lead_choose']({ path: '/eng/renamed' }))).toBeTruthy());

    fireEvent.click(screen.getByLabelText(m['page.hierarchy.strategy_adopt']()));
    await waitFor(() => expect(screen.getByText(m['page.hierarchy.lead_adopt']({ parent: '/eng/' }))).toBeTruthy());
    const items = [...screen.getByTestId('hierarchy-review').querySelectorAll('li')].map((li) => li.textContent);
    expect(items).toEqual([
      m['page.hierarchy.effect_flatten_self'](),
      m['page.hierarchy.effect_source_remainder']({ count: 2, path: '/docs/original', parent: '/docs/' }),
    ]);
  });

  it('shows the separate-move message for DESTINATION_SCOPE_DIFFERS, and the usual one for other conflicts', async () => {
    const refuseWith = (reason: string) =>
      previewAsync.mockRejectedValueOnce(new RenameTreeConflictError('refused', [{ path: '/docs/renamed/child', reasons: [reason] }], false));
    refuseWith('DESTINATION_SCOPE_DIFFERS');
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));

    await screen.findByText(m['page.rename.conflict_tree_scope_differs']());
    expect(screen.queryByText(m['page.rename.conflict_tree_description']())).toBeNull();
    expect(screen.getByText('/docs/renamed/child')).toBeTruthy();

    refuseWith('rename_tree.error.already_exists');
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));

    await screen.findByText(m['page.rename.conflict_tree_description']());
    expect(screen.queryByText(m['page.rename.conflict_tree_scope_differs']())).toBeNull();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['is for the page limit', MOVE_TOO_MANY_PAGES_MESSAGE, [], 'page.rename.conflict_tree_limit'],
    ['names no path for another reason', 'Failed to move the subtree.', [], 'page.rename.conflict_tree_partial'],
    [
      'names a page the user may not move',
      'Some pages cannot be moved by you.',
      [{ path: '/docs/original/child', reasons: ['PAGE_NOT_GRANTED'] }],
      'page.rename.conflict_tree_not_granted',
    ],
  ] as const)('does not blame the destination when the refusal %s', async (_case, refusal, conflicts, message) => {
    previewAsync.mockRejectedValueOnce(
      new RenameTreeConflictError(
        refusal,
        conflicts.map((conflict) => ({ path: conflict.path, reasons: [...conflict.reasons] })),
        false,
      ),
    );
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));

    await screen.findByText(m[message]());
    expect(screen.queryByText(m['page.rename.conflict_tree_description']())).toBeNull();
  });

  it('a pending answer with nothing to follow is reported without closing or navigating', async () => {
    const { HierarchyPendingError } = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
    mutateAsync.mockRejectedValueOnce(new HierarchyPendingError(''));
    const onOpenChange = vi.fn();
    replace.mockReset();
    render(<RenameDialog page={page} open onOpenChange={onOpenChange} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));
    await waitFor(() => expect(screen.getByText(m['page.hierarchy.pending']())).toBeTruthy());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(replace).not.toHaveBeenCalled();
  });
});

/**
 * RFC-0026 §13 C-1 — a page body may already hold headings whose ids equal
 * the dialog's old fixed field ids (or a generated `useId` value). Focus,
 * selection and every label must still reach the dialog's own fields.
 */
describe('RenameDialog — field references survive lookalike body headings', () => {
  /**
   * The body goes through the real page pipeline, which removes both the
   * lookalike fixed names and every generated-id lookalike from author
   * HTML; the dialog does not rely on that either way.
   */
  function mountLookalikeBody() {
    const html =
      '<h2 id="rename-new-path">body</h2><h2 id="rename-current-path">body</h2><h2 id="rename-include-descendants">body</h2>' +
      Array.from({ length: 64 }, (_, i) => `<h2 id="_r_${i.toString(32)}_">g</h2><h2 id="_R_${i.toString(32)}_">G</h2>`).join('');
    const node = renderMdastToReactNode({ type: 'root', children: [{ type: 'html', value: html }] }, { sectionWrap: false, components: {} });
    const { container } = render(<div data-testid="body">{node}</div>);
    expect(container.querySelectorAll('[id^="_r_"], [id^="_R_"]')).toHaveLength(0);
    return container;
  }

  it('focuses the new-path input and selects only the leaf, even with a same-named body heading mounted first', async () => {
    const body = mountLookalikeBody();
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    expect(body.querySelector('[id="rename-new-path"]')).toBeNull();
    const input = screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.selectionStart).toBe('/docs/'.length);
    expect(input.selectionEnd).toBe('/docs/original'.length);
  });

  it('keeps a select-all made on the already-focused field right after opening', async () => {
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    await waitFor(() => expect([input.selectionStart, input.selectionEnd]).toEqual(['/docs/'.length, '/docs/original'.length]));
    // The user's Ctrl/Cmd+A (or a test runner's fill) on the focused field: the whole value is theirs to replace.
    input.select();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, '/docs/original'.length]);
  });

  it('selects the leaf before the first frame, so a select-all made right away is never narrowed', () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
    try {
      render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
      const input = screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement;
      expect(document.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual(['/docs/'.length, '/docs/original'.length]);
      input.select();
      for (const frame of frames.splice(0)) frame(0);
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, '/docs/original'.length]);
    } finally {
      raf.mockRestore();
    }
  });

  it('every label is tied to its own field, never to a body heading', () => {
    const body = mountLookalikeBody();
    usePageList.mockReturnValue({ data: { pages: [{ path: '/docs/original/child' }] } });
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    const labels = Array.from(document.querySelectorAll('[role="dialog"] label')) as HTMLLabelElement[];
    expect(labels.length).toBeGreaterThanOrEqual(3);
    for (const label of labels) {
      expect(label.control).not.toBeNull();
      expect(label.control?.closest('[role="dialog"]')).not.toBeNull();
      expect(body.contains(label.control)).toBe(false);
      expect(label.htmlFor).not.toMatch(/^rename-/);
    }
    expect(screen.getByLabelText(m['page.rename.current_path']())).toHaveValue('/docs/original');
    expect(screen.getByRole('switch', { name: m['page.rename.include_descendants']() })).toBeTruthy();
  });

  it('shows an error state and blocks submit when the descendant list fails to load', () => {
    usePageList.mockReturnValue({ data: undefined, error: new Error('Failed to fetch page list'), refetch: vi.fn() });
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });

    expect(screen.getByText(m['page_list.failed_to_load']())).toBeTruthy();
    expect((screen.getByRole('button', { name: m['page.rename.submit']() }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps a select-all made on the already-focused field right after opening', async () => {
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    await waitFor(() => expect([input.selectionStart, input.selectionEnd]).toEqual(['/docs/'.length, '/docs/original'.length]));
    // The user's Ctrl/Cmd+A (or a test runner's fill) on the focused field: the whole value is theirs to replace.
    input.select();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, '/docs/original'.length]);
  });

  it.each([
    ['the page name', '/docs/'.length, '/docs/original'.length],
    ['the select-all the user made', 0, '/docs/original'.length],
    ['the caret the user placed', 3, 3],
  ])('puts back %s after the focus trap pulls focus into the field and selects all of it', async (_label, start, end) => {
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement;
    input.setSelectionRange(start, end);
    input.blur();
    // What Radix FocusScope does when focus returns from outside the dialog: focus, then select all.
    input.focus();
    input.select();
    await Promise.resolve();
    expect([input.selectionStart, input.selectionEnd]).toEqual([start, end]);
  });

  it('leaves the selection alone when the user comes back from another field of the dialog', async () => {
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement;
    screen.getByLabelText(m['page.rename.current_path']()).focus();
    input.focus();
    input.select();
    await Promise.resolve();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, '/docs/original'.length]);
  });
});

describe('RenameDialog — a move answered before it ended', () => {
  const RECORDS = 'crowi.pageAccess.runningOperations';
  const answer = (over: Record<string, unknown> = {}) => ({
    status: 200,
    json: async () => ({ operationId: 'op-1', state: 'running', stage: 'releasing', done: 3, total: 7, code: null, ...over }),
  });
  const reread = () => act(async () => void (await client.refetchQueries({ queryKey: ['page-access', 'operation'] })));
  const progressText = () => screen.getByTestId('rename-move-progress').textContent;
  const submit = () => screen.getByRole('button', { name: m['page.rename.submit']() }) as HTMLButtonElement;

  async function startMoving(newPath = '/docs/renamed', onOpenChange = vi.fn()) {
    const { HierarchyPendingError } = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
    mutateAsync.mockRejectedValueOnce(new HierarchyPendingError('op-1'));
    const view = render(<RenameDialog page={page} open onOpenChange={onOpenChange} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: newPath } });
    fireEvent.click(submit());
    await waitFor(() => expect(screen.getByTestId('rename-move-progress')).toBeTruthy());
    return { view, onOpenChange };
  }

  it('counts the Pages with the move fields locked, then sends the same move again and reports it', async () => {
    progressGet.mockResolvedValue(answer());
    const { onOpenChange } = await startMoving();
    await waitFor(() => expect(progressText()).toContain(m['edit.page_access.held_progress']({ done: 3, total: 7 })));
    expect(progressText()).toContain(m['page.hierarchy.move_running']());
    expect((screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement).disabled).toBe(true);
    expect(submit().disabled).toBe(true);
    expect((screen.getByRole('button', { name: m['page.rename.cancel']() }) as HTMLButtonElement).disabled).toBe(false);
    expect(window.localStorage.getItem(RECORDS)).toContain('"toPath":"/docs/renamed"');

    progressGet.mockResolvedValue(answer({ state: 'waiting' }));
    await reread();
    await waitFor(() => expect(progressText()).toContain(m['page.hierarchy.move_waiting']()));

    progressGet.mockResolvedValue(answer({ state: 'applied', stage: null, done: 7 }));
    await reread();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/docs/renamed'));
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expect(mutateAsync.mock.calls[1][0]).toEqual(mutateAsync.mock.calls[0][0]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(window.localStorage.getItem(RECORDS)).toBeNull();
  });

  it('shows a failed move as the answer to sending it again', async () => {
    progressGet.mockResolvedValue(answer({ state: 'failed', stage: null, code: 'CONFLICT' }));
    mutateAsync.mockReset();
    const { HierarchyPendingError } = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
    mutateAsync.mockRejectedValueOnce(new HierarchyPendingError('op-1')).mockRejectedValueOnce(new Error('the move was refused'));
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    fireEvent.click(submit());
    await screen.findByText('the move was refused');
    expect(screen.queryByTestId('rename-move-progress')).toBeNull();
    expect(submit().disabled).toBe(false);
    expect(window.localStorage.getItem(RECORDS)).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it('goes back to the unfinished notice when the progress is not found', async () => {
    progressGet.mockResolvedValue({ status: 404, json: async () => ({}) });
    const { HierarchyPendingError } = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
    mutateAsync.mockRejectedValueOnce(new HierarchyPendingError('op-1'));
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    fireEvent.click(submit());
    await screen.findByText(m['page.hierarchy.pending']());
    expect(screen.queryByTestId('rename-move-progress')).toBeNull();
    expect(submit().disabled).toBe(false);
    expect(window.localStorage.getItem(RECORDS)).toBeNull();
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it('keeps the record when closed while moving, and leaves the move to the page', async () => {
    progressGet.mockResolvedValue(answer());
    const { view } = await startMoving();
    view.unmount();
    expect(window.localStorage.getItem(RECORDS)).toContain('op-1');
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it('writes a long path and five-digit counts without cutting them', async () => {
    const long = `/docs/${'very-long-section-name/'.repeat(12)}page`;
    progressGet.mockResolvedValue(answer({ done: 12345, total: 54321 }));
    await startMoving(long);
    await waitFor(() => expect(progressText()).toContain(m['edit.page_access.held_progress']({ done: 12345, total: 54321 })));
    expect(screen.getByTestId('rename-move-progress').querySelector('.wrap-anywhere')).not.toBeNull();
    expect((screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement).value).toBe(long);
  });
});

describe('RenameDialog — an answer that does not say how the move ended', () => {
  const RECORDS = 'crowi.pageAccess.runningOperations';
  const ended = (state: string) => ({
    status: 200,
    json: async () => ({ operationId: 'op-1', state, stage: null, done: 7, total: 7, code: null }),
  });

  async function errors() {
    return vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
  }
  function submitMove(onOpenChange = vi.fn()) {
    const view = render(<RenameDialog page={page} open onOpenChange={onOpenChange} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));
    return { view, onOpenChange };
  }
  const later = () => act(async () => void (await vi.advanceTimersByTimeAsync(RESEND_DELAY_MS)));

  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it('does not call the first send a failure', async () => {
    const { MoveUnconfirmedError } = await errors();
    mutateAsync.mockReset();
    mutateAsync.mockRejectedValueOnce(new MoveUnconfirmedError());
    submitMove();
    await screen.findByText(m['page.rename.unconfirmed']());
    expect(screen.queryByText(m['page.rename.error_title']())).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it('sends the finished move again after a while and reports it, keeping the record until then', async () => {
    const { HierarchyPendingError, MoveUnconfirmedError } = await errors();
    mutateAsync.mockReset();
    mutateAsync
      .mockRejectedValueOnce(new HierarchyPendingError('op-1'))
      .mockRejectedValueOnce(new MoveUnconfirmedError())
      .mockResolvedValue({ page: { ...page, path: '/docs/renamed' }, renamedCount: 1 });
    progressGet.mockResolvedValue(ended('applied'));
    submitMove();
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    expect(window.localStorage.getItem(RECORDS)).toContain('op-1');
    expect(screen.queryByText(m['page.rename.error_title']())).toBeNull();
    await later();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/docs/renamed'));
    expect(mutateAsync).toHaveBeenCalledTimes(3);
    expect(window.localStorage.getItem(RECORDS)).toBeNull();
  });

  it('takes an applied move as done when its result can never be read', async () => {
    const { HierarchyPendingError, MoveUnconfirmedError } = await errors();
    mutateAsync.mockReset();
    mutateAsync.mockRejectedValueOnce(new HierarchyPendingError('op-1')).mockRejectedValue(new MoveUnconfirmedError());
    progressGet.mockResolvedValue(ended('applied'));
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { onOpenChange } = submitMove();
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    await later();
    await later();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/docs/renamed'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(invalidate).toHaveBeenCalled();
    expect(notifyInfo).toHaveBeenCalledWith(m['page.hierarchy.move_done']());
    expect(window.localStorage.getItem(RECORDS)).toBeNull();
  });

  it('does not move the screen for an answer that arrives after it was closed', async () => {
    const { HierarchyPendingError } = await errors();
    let answerResend: (result: RenamePageResult) => void = () => undefined;
    mutateAsync.mockReset();
    mutateAsync.mockRejectedValueOnce(new HierarchyPendingError('op-1')).mockReturnValueOnce(new Promise((resolve) => (answerResend = resolve)));
    progressGet.mockResolvedValue(ended('applied'));
    const { view } = submitMove();
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    view.unmount();
    await act(async () => answerResend({ page: { ...page, path: '/docs/renamed' }, renamedCount: 1 }));
    expect(replace).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(RECORDS)).toContain('op-1');
  });

  it('does not move the screen when it was closed while the first send was on its way', async () => {
    let answer: (result: RenamePageResult) => void = () => undefined;
    mutateAsync.mockReset();
    mutateAsync.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { view } = submitMove();
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => answer({ page: { ...page, path: '/docs/renamed' }, renamedCount: 1 }));
    expect(replace).not.toHaveBeenCalled();
  });

  it('retries a resend answered pending with nothing to follow, as one with no answer', async () => {
    const { HierarchyPendingError } = await errors();
    mutateAsync.mockReset();
    mutateAsync
      .mockRejectedValueOnce(new HierarchyPendingError('op-1'))
      .mockRejectedValueOnce(new HierarchyPendingError(''))
      .mockResolvedValue({ page: { ...page, path: '/docs/renamed' }, renamedCount: 1 });
    progressGet.mockResolvedValue(ended('applied'));
    submitMove();
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    expect(window.localStorage.getItem(RECORDS)).toContain('op-1');
    await later();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/docs/renamed'));
    expect(window.localStorage.getItem(RECORDS)).toBeNull();
  });

  it.each(['refused', 'unanswered'])('says so when the first send was %s after it was closed', async (kind) => {
    const { MoveUnconfirmedError } = await errors();
    const failure = kind === 'refused' ? new Error('the move was refused') : new MoveUnconfirmedError();
    let fail: (error: Error) => void = () => undefined;
    mutateAsync.mockReset();
    mutateAsync.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    const { view } = submitMove();
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => fail(failure));
    expect(notifyError).toHaveBeenCalledWith(failure.message);
  });

  it('sends an unanswered move again as it was, without reviewing it anew', async () => {
    const { MoveUnconfirmedError } = await errors();
    mutateAsync.mockReset();
    mutateAsync.mockRejectedValueOnce(new MoveUnconfirmedError()).mockResolvedValue({ page: { ...page, path: '/docs/renamed' }, renamedCount: 1 });
    submitMove();
    await screen.findByText(m['page.rename.unconfirmed']());
    previewAsync.mockClear();
    previewAsync.mockRejectedValue(new Error('the destination already exists'));
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/docs/renamed'));
    expect(previewAsync).not.toHaveBeenCalled();
    expect(mutateAsync.mock.calls[1][0]).toEqual(mutateAsync.mock.calls[0][0]);
  });

  it('reviews again once the move was changed after an unanswered one', async () => {
    const { MoveUnconfirmedError } = await errors();
    mutateAsync.mockReset();
    mutateAsync.mockRejectedValueOnce(new MoveUnconfirmedError()).mockResolvedValue({ page: { ...page, path: '/docs/other' }, renamedCount: 1 });
    submitMove();
    await screen.findByText(m['page.rename.unconfirmed']());
    previewAsync.mockClear();
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/other' } });
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    expect(previewAsync).toHaveBeenCalledTimes(1);
  });

  it('does not resend the unanswered move once the strategy was changed', async () => {
    const { MoveUnconfirmedError } = await errors();
    const unchosen: MovePreview = {
      ...legacyPreview,
      mode: 'model',
      sameScope: false,
      canExecute: false,
      allowedStrategies: [
        { strategy: 'adopt-destination', allowed: true, reason: null },
        { strategy: 'keep-original', allowed: true, reason: null },
      ],
    };
    const chosen: MovePreview = {
      ...unchosen,
      canExecute: true,
      previewToken: 'v1.token',
      confirmation: { destructive: { digest: 'gone-digest', reason: 'predecessor-unreadable' } },
    };
    previewAsync.mockResolvedValueOnce(unchosen).mockResolvedValue(chosen);
    mutateAsync.mockReset();
    mutateAsync.mockRejectedValueOnce(new MoveUnconfirmedError()).mockResolvedValue({ page: { ...page, path: '/docs/renamed' }, renamedCount: 1 });
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    const submit = () => screen.getByRole('button', { name: m['page.hierarchy.confirm']() }) as HTMLButtonElement;
    const acknowledge = () => fireEvent.click(screen.getByLabelText(m['page.hierarchy.destructive_label']()));
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));
    await waitFor(() => expect(screen.getByTestId('hierarchy-review')).toBeTruthy());
    fireEvent.click(screen.getByLabelText(m['page.hierarchy.strategy_adopt']()));
    await waitFor(() => expect(screen.getByLabelText(m['page.hierarchy.destructive_label']())).toBeTruthy());
    acknowledge();
    fireEvent.click(submit());
    await screen.findByText(m['page.rename.unconfirmed']());

    fireEvent.click(screen.getByLabelText(m['page.hierarchy.strategy_keep']()));
    await waitFor(() => expect(previewAsync).toHaveBeenCalledTimes(3));
    acknowledge();
    await waitFor(() => expect(submit().disabled).toBe(false));
    fireEvent.click(submit());
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    expect(mutateAsync.mock.calls[1][0]).toMatchObject({ strategy: 'keep-original' });
  });

  it('records that the pages under it move too', async () => {
    const { HierarchyPendingError } = await errors();
    usePageList.mockReturnValue({ data: { pages: [{ _id: 'c', path: '/docs/original/child' }] } });
    mutateAsync.mockReset();
    mutateAsync.mockRejectedValueOnce(new HierarchyPendingError('op-1'));
    progressGet.mockResolvedValue({
      status: 200,
      json: async () => ({ operationId: 'op-1', state: 'running', stage: 'preparing', done: 0, total: 7, code: null }),
    });
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: m['page.rename.submit']() }));
    await waitFor(() => expect(screen.getByTestId('rename-move-progress')).toHaveTextContent(m['page.hierarchy.move_preparing']()));
    expect(screen.getByTestId('rename-move-progress')).not.toHaveTextContent('0 / 7');
    expect(window.localStorage.getItem(RECORDS)).toContain('"subtree":true');
  });
});
