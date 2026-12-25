import type { MovePagePreviewRequest, MovePreview, PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenamePageResult, RenamePageVariables } from '@/lib/use-page-mutations';

const { mutateAsync, previewAsync, push, useMovePreview, useRenamePage } = vi.hoisted(() => ({
  mutateAsync: vi.fn<(variables: RenamePageVariables) => Promise<RenamePageResult>>(),
  previewAsync: vi.fn<(variables: MovePagePreviewRequest) => Promise<MovePreview>>(),
  push: vi.fn(),
  useMovePreview: vi.fn(),
  useRenamePage: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@/lib/use-page-mutations', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
  return { ...actual, useMovePreview, useRenamePage };
});

import { PortalizeDialog } from './portalize-dialog';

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
  mutateAsync.mockReset();
  previewAsync.mockReset();
  push.mockReset();
  mutateAsync.mockResolvedValue({ page: { ...page, path: '/docs/original/' }, renamedCount: 1 });
  previewAsync.mockResolvedValue(legacyPreview);
  useMovePreview.mockReturnValue({ mutateAsync: previewAsync, isPending: false });
  useRenamePage.mockReturnValue({ mutateAsync, isPending: false });
});

describe('PortalizeDialog', () => {
  it('reviews the move to the portal path with the same fields it then executes', async () => {
    render(<PortalizeDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: m['page.portalize.submit']() }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(previewAsync).toHaveBeenCalledWith({ page_id: 'page-1', new_path: '/docs/original/', include_descendants: false, create_redirect: true });
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ page_id: 'page-1', new_path: '/docs/original/', create_redirect: true, revision_id: 'revision-1' });
    await waitFor(() => expect(push).toHaveBeenCalled());
  });

  it('portalizing a page with its own permissions and pages under it changes no access, so it runs without a review', async () => {
    previewAsync.mockResolvedValue({
      ...legacyPreview,
      mode: 'model',
      visibleAnchorCount: 1,
      previewToken: 'v1.portal',
      effects: [
        { kind: 'source-remainder', visiblePageCount: 0 },
        { kind: 'destination-absorption', visiblePageCount: 0 },
        { kind: 'restore-self', visiblePageCount: 0 },
        { kind: 'flatten', visiblePageCount: 0 },
      ],
    });
    render(<PortalizeDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: m['page.portalize.submit']() }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('hierarchy-review')).toBeNull();
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ previewToken: 'v1.portal' });
  });

  it('a review shown for a portalize says the page keeps its permissions at the portal path', async () => {
    previewAsync.mockResolvedValue({
      ...legacyPreview,
      mode: 'model',
      visibleAnchorCount: 1,
      previewToken: 'v1.portal',
      confirmation: { scopeEffect: { digest: 'portal-digest' } },
    });
    render(<PortalizeDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: m['page.portalize.submit']() }));
    await waitFor(() => expect(screen.getByTestId('hierarchy-review')).toBeTruthy());
    expect(screen.getByText(m['page.hierarchy.lead_carry_over']({ path: '/docs/original/' }))).toBeTruthy();
    expect(screen.getByTestId('hierarchy-review').querySelectorAll('li')).toHaveLength(0);
  });

  it('a model review that changes the scope waits for confirmation, and a 202 neither closes nor navigates', async () => {
    const { HierarchyPendingError } = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
    previewAsync.mockResolvedValue({
      ...legacyPreview,
      mode: 'model',
      previewToken: 'v1.portal',
      visibleAnchorCount: 1,
      confirmation: { scopeEffect: { digest: 'portal-digest' } },
    });
    mutateAsync.mockRejectedValueOnce(new HierarchyPendingError('op-2'));
    const onOpenChange = vi.fn();
    render(<PortalizeDialog page={page} open onOpenChange={onOpenChange} />);
    const submit = screen.getByRole('button', { name: m['page.portalize.submit']() });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.getByTestId('hierarchy-review')).toBeTruthy());
    expect(mutateAsync).not.toHaveBeenCalled();

    fireEvent.click(submit);
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ previewToken: 'v1.portal', scopeConfirmationDigest: 'portal-digest' });
    await waitFor(() => expect(screen.getByText(m['page.hierarchy.pending']())).toBeTruthy());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(push).not.toHaveBeenCalled();
  });
});
