import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';
import { formatDateTime } from '@/lib/date-utils';

const hooks = vi.hoisted(() => ({
  useAdminSearchMissSettings: vi.fn(),
  useUpdateAdminSearchMissSettings: vi.fn(),
  useAdminSearchMissQueries: vi.fn(),
  useDeleteAdminSearchMissQueries: vi.fn(),
}));
vi.mock('@/lib/use-admin-search-misses', () => hooks);

import { SearchMissesForm } from './search-misses-form';

afterEach(() => cleanup());

interface Group {
  query: string;
  count: number;
  lastAt: string;
}

function setup(groups: Group[] = [], truncated = false) {
  const mutateAsync = vi.fn().mockResolvedValue({});
  const mutate = vi.fn();
  hooks.useAdminSearchMissSettings.mockReturnValue({
    data: { enabled: false, retentionDays: 90, storedCount: groups.length },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  });
  hooks.useUpdateAdminSearchMissSettings.mockReturnValue({ mutateAsync, isPending: false, isError: false });
  hooks.useDeleteAdminSearchMissQueries.mockReturnValue({ mutate, isPending: false, isError: false });
  hooks.useAdminSearchMissQueries.mockReturnValue({
    data: { meta: { groups: groups.length, truncated }, data: groups },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  });
  render(<SearchMissesForm />);
  return { mutateAsync, mutate };
}

const group = (query: string): Group => ({ query, count: 2, lastAt: '2026-05-18T11:13:00.000Z' });

describe('SearchMissesForm', () => {
  it('explains what is stored, including that zero results can be a matter of permissions', () => {
    setup();
    expect(screen.getByText(m['admin.search_misses.permission_notice']())).toBeTruthy();
    expect(screen.getByText(m['admin.search_misses.stored_notice']())).toBeTruthy();
    expect(screen.getByText(m['admin.search_misses.not_stored_notice']())).toBeTruthy();
  });

  it('saves the switch and the retention period together', async () => {
    const { mutateAsync } = setup();
    fireEvent.click(screen.getByRole('switch', { name: m['admin.search_misses.enabled_label']() }));
    fireEvent.change(screen.getByLabelText(m['admin.search_misses.retention_label']()), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.search_misses.save']() }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ enabled: true, retentionDays: 30 }));
  });

  it('refuses a retention period outside the range', () => {
    setup();
    fireEvent.change(screen.getByLabelText(m['admin.search_misses.retention_label']()), { target: { value: '0' } });
    expect(screen.getByRole('button', { name: m['admin.search_misses.save']() })).toHaveProperty('disabled', true);
  });

  it('deletes the records only after confirmation', async () => {
    const { mutate } = setup();
    fireEvent.click(screen.getByRole('button', { name: m['admin.search_misses.delete']() }));
    expect(mutate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: m['admin.search_misses.delete_confirm_action']() }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('shows the empty state without rows', () => {
    setup();
    expect(screen.getByText(m['admin.search_misses.empty']())).toBeTruthy();
    expect(screen.queryByTestId('search-miss-list')).toBeNull();
  });

  it('draws one row with its count and time', () => {
    setup([group('foo')]);
    expect(screen.getByText('foo')).toBeTruthy();
    expect(screen.getByText(m['admin.search_misses.count']({ count: 2 }))).toBeTruthy();
    expect(screen.getByText(m['admin.search_misses.last_at']({ time: formatDateTime('2026-05-18T11:13:00.000Z') }))).toBeTruthy();
  });

  it('draws many rows and says when the list was cut', () => {
    setup(
      Array.from({ length: 100 }, (_, i) => group(`q${i}`)),
      true,
    );
    expect(screen.getAllByRole('listitem').filter((li) => li.closest('[data-testid="search-miss-list"]'))).toHaveLength(100);
    expect(screen.getByText(m['admin.search_misses.truncated']({ limit: 100 }))).toBeTruthy();
  });

  it('cuts a long query to one line and keeps the whole text in the title', () => {
    const long = 'x'.repeat(200);
    setup([group(long)]);
    const text = screen.getByText(long);
    expect(text.className).toContain('truncate');
    expect(text.getAttribute('title')).toBe(long);
  });
});
