import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse } from '@/lib/test-utils/mocks';

const { remove, adminRemove } = vi.hoisted(() => ({ remove: vi.fn(), adminRemove: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { feeds: { ':id': { $delete: remove } }, admin: { feeds: { ':id': { $delete: adminRemove } } } },
}));

import * as m from '@paraglide/messages.js';
import { FeedDeleteDialog, type FeedDeleteMode } from './feed-delete-dialog';

const onOpenChange = vi.fn();
const onDeleted = vi.fn();

function open(mode: FeedDeleteMode) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <FeedDeleteDialog open mode={mode} feed={{ id: 'feed-1', name: 'Daily' }} onOpenChange={onOpenChange} onDeleted={onDeleted} />
    </QueryClientProvider>,
  );
  return within(screen.getByRole('alertdialog'));
}

beforeEach(() => {
  remove.mockReset().mockResolvedValue(makeApiResponse(200, { ok: true }));
  adminRemove.mockReset().mockResolvedValue(makeApiResponse(200, { ok: true }));
  onOpenChange.mockReset();
  onDeleted.mockReset();
});

const confirm = (dialog: ReturnType<typeof open>) => dialog.getByRole('button', { name: m['feeds.view.delete_confirm']() });

describe('FeedDeleteDialog', () => {
  it('deletes as the owner through the feed route', async () => {
    const dialog = open('owner');
    expect(dialog.getByText(m['feeds.view.delete_owner_title']({ name: 'Daily' }))).toBeInTheDocument();
    expect(dialog.getByText(m['feeds.view.delete_owner_body']())).toBeInTheDocument();

    fireEvent.click(confirm(dialog));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(remove).toHaveBeenCalledWith({ param: { id: 'feed-1' } });
    expect(adminRemove).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('deletes as an administrator through the admin route, with its own copy', async () => {
    const dialog = open('admin');
    expect(dialog.getByText(m['feeds.view.delete_admin_body']())).toBeInTheDocument();

    fireEvent.click(confirm(dialog));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(adminRemove).toHaveBeenCalledWith({ param: { id: 'feed-1' } });
    expect(remove).not.toHaveBeenCalled();
  });

  it('treats a feed that is already gone as deleted', async () => {
    remove.mockResolvedValue(makeApiResponse(404, {}));
    fireEvent.click(confirm(open('owner')));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
  });

  it('does not close on click, and locks both buttons while the request is running', async () => {
    remove.mockReturnValue(new Promise(() => {}));
    const dialog = open('owner');
    fireEvent.click(confirm(dialog));

    await waitFor(() => expect(confirm(dialog)).toBeDisabled());
    expect(dialog.getByRole('button', { name: m['feeds.view.delete_cancel']() })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it.each([
    [500, () => m['feeds.delete.error']()],
    [403, () => m['feeds.delete.forbidden']()],
  ])('stays open and reports a %s in its own words', async (status, message) => {
    remove.mockResolvedValue(makeApiResponse(status, { error: { message: 'server says' } }));
    const dialog = open('owner');
    fireEvent.click(confirm(dialog));

    expect(await dialog.findByText(message())).toBeInTheDocument();
    expect(dialog.queryByText('server says')).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
  });
});
