import type { MovePreview, PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeletePageVariables } from '@/lib/use-page-mutations';

const { deleteAsync, previewAsync, replace, useDeletePage, useTrashPreview } = vi.hoisted(() => ({
  deleteAsync: vi.fn<(variables: DeletePageVariables) => Promise<PageWithRevision>>(),
  previewAsync: vi.fn<(variables: { page_id: string }) => Promise<MovePreview>>(),
  replace: vi.fn(),
  useDeletePage: vi.fn(),
  useTrashPreview: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
vi.mock('@/lib/use-page-mutations', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
  return { ...actual, useDeletePage, useTrashPreview };
});

import { DeletePageDialog } from './delete-page-dialog';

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

const renderDialog = (onOpenChange = vi.fn()) => {
  render(<DeletePageDialog pageId="page-1" pagePath="/docs/guide/example" revisionId="rev-1" open onOpenChange={onOpenChange} />);
  return onOpenChange;
};

beforeEach(() => {
  deleteAsync.mockReset();
  previewAsync.mockReset();
  replace.mockReset();
  deleteAsync.mockResolvedValue({ _id: 'page-1', path: '/trash/docs/guide/example' } as PageWithRevision);
  previewAsync.mockResolvedValue(legacyPreview);
  useDeletePage.mockReturnValue({ mutateAsync: deleteAsync, reset: vi.fn(), isPending: false });
  useTrashPreview.mockReturnValue({ mutateAsync: previewAsync, reset: vi.fn(), isPending: false });
});

describe('DeletePageDialog (RFC-0026 M) — AC-12', () => {
  it('reviews a move to the trash first and, for a legacy review, deletes and navigates to the parent', async () => {
    const onOpenChange = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: m['page.delete.submit_soft']() }));
    await waitFor(() => expect(deleteAsync).toHaveBeenCalledTimes(1));
    expect(previewAsync).toHaveBeenCalledWith({ page_id: 'page-1' });
    expect(deleteAsync.mock.calls[0][0]).toEqual({ page_id: 'page-1', revision_id: 'rev-1', completely: undefined });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(replace).toHaveBeenCalledWith('/docs/guide');
  });

  it('a model review that changes the scope waits for the confirmation, then sends its token and digest', async () => {
    previewAsync.mockResolvedValue({
      ...legacyPreview,
      mode: 'model',
      previewToken: 'v1.trash',
      effects: [{ kind: 'source-remainder', visiblePageCount: 2 }],
      confirmation: { scopeEffect: { digest: 'trash-digest' } },
    });
    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: m['page.delete.submit_soft']() }));
    await waitFor(() => expect(screen.getByTestId('hierarchy-review')).toBeTruthy());
    expect(deleteAsync).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: m['page.hierarchy.confirm']() }));
    await waitFor(() => expect(deleteAsync).toHaveBeenCalledTimes(1));
    expect(deleteAsync.mock.calls[0][0]).toMatchObject({ page_id: 'page-1', previewToken: 'v1.trash', scopeConfirmationDigest: 'trash-digest' });
  });

  it('a permanent delete has no review and keeps its existing success', async () => {
    deleteAsync.mockResolvedValue({ _id: 'page-1', path: '/docs/guide/example' } as PageWithRevision);
    const onOpenChange = renderDialog();
    fireEvent.click(screen.getByLabelText(m['page.delete.completely_label']()));
    fireEvent.click(screen.getByRole('button', { name: m['page.delete.submit_hard']() }));
    await waitFor(() => expect(deleteAsync).toHaveBeenCalledTimes(1));
    expect(previewAsync).not.toHaveBeenCalled();
    expect(deleteAsync.mock.calls[0][0]).toEqual({ page_id: 'page-1', revision_id: 'rev-1', completely: true });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each([false, true])('a pending answer (completely: %s) is not reported as a success: the dialog stays open and nothing navigates', async (completely) => {
    const { HierarchyPendingError } = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
    deleteAsync.mockRejectedValue(new HierarchyPendingError('op-4'));
    const onOpenChange = renderDialog();
    if (completely) fireEvent.click(screen.getByLabelText(m['page.delete.completely_label']()));
    fireEvent.click(screen.getByRole('button', { name: completely ? m['page.delete.submit_hard']() : m['page.delete.submit_soft']() }));
    await waitFor(() => expect(screen.getByText(m['page.hierarchy.pending']())).toBeTruthy());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(replace).not.toHaveBeenCalled();
  });
});
