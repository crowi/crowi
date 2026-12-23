import { FEED_LIMITS } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse } from '@/lib/test-utils/mocks';

const { autocomplete, users } = vi.hoisted(() => ({ autocomplete: vi.fn(), users: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClient: { pages: { autocomplete: { $get: autocomplete } }, users: { $get: users } } }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));

import { m } from '@paraglide/messages.js';
import type { FeedFormCondition } from '@/lib/feed-definition';
import { FeedConditionRow } from './feed-condition-row';

const onRemove = vi.fn();
const changes = vi.fn();

function Harness({ initial, error }: { initial: FeedFormCondition; error?: string }) {
  const [row, setRow] = useState(initial);
  return (
    <FeedConditionRow
      row={row}
      limits={{ ...FEED_LIMITS }}
      withinUnits={['h', 'd', 'w']}
      resolve={() => ({ state: 'unknown' })}
      remember={() => {}}
      error={error}
      onRemove={onRemove}
      onChange={(next) => {
        changes(next);
        setRow(next);
      }}
    />
  );
}

const renderRow = (initial: FeedFormCondition, error?: string) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Harness initial={initial} error={error} />
    </QueryClientProvider>,
  );

const group = (name: string) => screen.getByRole('group', { name });
const lastChange = () => changes.mock.lastCall?.[0];

beforeEach(() => {
  onRemove.mockReset();
  changes.mockReset();
  autocomplete.mockReset().mockResolvedValue(makeApiResponse(200, { results: [{ label: '/projects/alpha' }] }));
  users.mockReset().mockResolvedValue(makeApiResponse(200, { users: [] }));
});

describe('FeedConditionRow', () => {
  it('groups a path condition in a fieldset and offers paths for what is typed', async () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: [''] });
    expect(group(m['feeds.builder.add_path']()).tagName).toBe('FIELDSET');
    const input = screen.getByRole('textbox', { name: m['feeds.builder.path_value']() });
    expect(input).toHaveClass('[overflow-wrap:anywhere]');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '/proj' } });
    const suggestion = await screen.findByRole('button', { name: '/projects/alpha' }, { timeout: 2000 });
    expect(suggestion).toHaveClass('[overflow-wrap:anywhere]');
    fireEvent.click(suggestion);

    expect(lastChange().values).toEqual(['/projects/alpha']);
  });

  it('asks for suggestions only while the value is short enough for the lookup', async () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: [`/${'a'.repeat(128)}`] });
    fireEvent.focus(screen.getByRole('textbox'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 500)));

    expect(autocomplete).not.toHaveBeenCalled();
  });

  it('adds and removes path values', () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: ['/a'] });
    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.path_add']() }));
    expect(lastChange().values).toEqual(['/a', '']);

    fireEvent.click(screen.getAllByRole('button', { name: m['feeds.builder.path_remove']() })[0]);
    expect(lastChange().values).toEqual(['']);
  });

  it('keeps the suggestions while one is pressed, and closes them on Escape', async () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: [''] });
    const input = screen.getByRole('textbox', { name: m['feeds.builder.path_value']() });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '/proj' } });
    const suggestion = await screen.findByRole('button', { name: '/projects/alpha' }, { timeout: 2000 });

    // A cancelled mousedown leaves the focus in the input, also where a button would not take it.
    expect(fireEvent.mouseDown(suggestion)).toBe(false);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: m['feeds.builder.path_suggestions']() })).not.toBeInTheDocument();
  });

  it('keeps the focus in the row when a path value is removed', () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: ['/a', '/b', '/c'] });
    const removes = () => screen.queryAllByRole('button', { name: m['feeds.builder.path_remove']() });

    fireEvent.click(removes()[2]);
    expect(removes()[1]).toHaveFocus();
    fireEvent.click(removes()[1]);
    expect(screen.getByRole('button', { name: m['feeds.builder.path_add']() })).toHaveFocus();
  });

  it('keeps the focus in the row when a person is removed', () => {
    renderRow({
      id: 'c1',
      kind: 'author',
      users: [
        { id: 's1', user: null },
        { id: 's2', user: null },
      ],
      viewer: false,
    });
    const removes = () => screen.queryAllByRole('button', { name: m['feeds.builder.remove_user']() });

    fireEvent.click(removes()[1]);
    expect(removes()[0]).toHaveFocus();
    fireEvent.click(removes()[0]);
    expect(screen.getByRole('button', { name: m['feeds.builder.people_add']() })).toHaveFocus();
  });

  it('chooses people or the person viewing', () => {
    renderRow({ id: 'c1', kind: 'author', users: [{ id: 's1', user: null }], viewer: false });
    expect(screen.getByRole('combobox', { name: m['feeds.builder.people_add']() })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: m['feeds.builder.viewer']() }));

    expect(lastChange().viewer).toBe(true);
  });

  it('marks a deleted person and lets them be removed or replaced', () => {
    renderRow({ id: 'c1', kind: 'lastUpdater', users: [{ id: 's1', user: { id: 'u9', username: '', name: '', deleted: true } }], viewer: false });

    expect(screen.getByText(m['feeds.builder.deleted_user_chip']())).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: m['feeds.builder.people_add']() })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.remove_user']() }));
    expect(lastChange().users).toEqual([]);
  });

  it('takes an instant to the second and stores it in UTC', () => {
    renderRow({ id: 'c1', kind: 'updatedAt', start: 'after', within: { n: '', unit: 'd' }, after: '2026-01-01T00:00:05Z', before: '' });
    const input = screen.getByLabelText(m['feeds.builder.time_start_after']());

    expect(input).toHaveAttribute('step', '1');
    expect((input as HTMLInputElement).value).toMatch(/^2026-01-01T00:00:05/);
    fireEvent.change(input, { target: { value: '2026-02-03T04:05:06' } });
    expect(lastChange().after).toBe('2026-02-03T04:05:06Z');
  });

  it('keeps a relative period as number and unit', () => {
    renderRow({ id: 'c1', kind: 'updatedAt', start: 'within', within: { n: '', unit: 'd' }, after: '', before: '' });
    fireEvent.change(screen.getByLabelText(m['feeds.builder.time_number']()), { target: { value: '7' } });

    expect(lastChange().within).toEqual({ n: '7', unit: 'd' });
    expect(screen.getByRole('combobox', { name: m['feeds.builder.time_unit']() })).toBeInTheDocument();
  });

  it('takes a depth range and kinds of page', () => {
    const { unmount } = renderRow({ id: 'c1', kind: 'depth', min: '', max: '' });
    fireEvent.change(screen.getByLabelText(m['feeds.builder.depth_max']()), { target: { value: '3' } });
    expect(lastChange().max).toBe('3');
    unmount();

    renderRow({ id: 'c2', kind: 'type', in: [] });
    fireEvent.click(screen.getByRole('checkbox', { name: m['feeds.builder.type_user']() }));
    expect(lastChange().in).toEqual(['user']);
  });

  it('ties the error to the controls', () => {
    renderRow({ id: 'c1', kind: 'depth', min: '', max: '' }, 'wrong depth');
    const input = screen.getByLabelText(m['feeds.builder.depth_min']());

    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('wrong depth');
  });

  it('keeps a clause it cannot show as one row that can only be removed', async () => {
    const raw = { field: 'text', query: 'secret' };
    renderRow({ id: 'c1', kind: 'locked', raw, reason: 'unknown' });

    const row = group(m['feeds.builder.locked_condition']());
    expect(row.querySelectorAll('input, select, textarea, [role="combobox"]')).toHaveLength(0);
    expect(screen.queryByText('secret')).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.remove_condition']() })));
    expect(onRemove).toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
  });
});
