import { FEED_LIMITS } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FEED_ROLES, makeFeedSchemaResponse, makeRoleSchemaResponse } from '@/lib/test-utils/feed-factories';
import { makeApiResponse } from '@/lib/test-utils/mocks';

const { autocomplete, users } = vi.hoisted(() => ({ autocomplete: vi.fn(), users: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClient: { pages: { autocomplete: { $get: autocomplete } }, users: { $get: users } } }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));

import { m } from '@paraglide/messages.js';
import { type FeedFormCondition, type FeedFormDefinition, toFeedRequestDefinition } from '@/lib/feed-definition';
import { FeedConditionRow, type FeedRoleChoices } from './feed-condition-row';

const onRemove = vi.fn();
const changes = vi.fn();

const NO_ROLES: FeedRoleChoices = { catalog: makeFeedSchemaResponse(), pending: false, failed: false, retry: () => {} };

type HarnessProps = { initial: FeedFormCondition; error?: string; roleChoices?: FeedRoleChoices; blockedDescribedBy?: string };

function Harness({ initial, error, roleChoices = NO_ROLES, blockedDescribedBy }: HarnessProps) {
  const [row, setRow] = useState(initial);
  return (
    <FeedConditionRow
      row={row}
      limits={{ ...FEED_LIMITS }}
      withinUnits={['h', 'd', 'w']}
      resolve={() => ({ state: 'unknown' })}
      remember={() => {}}
      roleChoices={roleChoices}
      error={error}
      blockedDescribedBy={blockedDescribedBy}
      onRemove={onRemove}
      onChange={(next) => {
        changes(next);
        setRow(next);
      }}
    />
  );
}

const renderRow = (initial: FeedFormCondition, error?: string, roleChoices?: FeedRoleChoices, blockedDescribedBy?: string) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Harness initial={initial} error={error} roleChoices={roleChoices} blockedDescribedBy={blockedDescribedBy} />
    </QueryClientProvider>,
  );

const removeCondition = (field: 'add_author' | 'conditions') =>
  screen.getByRole('button', { name: m['feeds.builder.remove_condition_named']({ name: m[`feeds.builder.${field}`]() }) });
const group = (name: string) => screen.getByRole('group', { name });
const lastChange = () => changes.mock.lastCall?.[0];
/** The clause the row would be sent as after its last change. */
const sentClause = () => {
  const form: FeedFormDefinition = { schemaVersion: 1, sort: { by: 'updatedAt', dir: 'desc' }, match: [lastChange()], exclude: [], lockedDefinition: false };
  return toFeedRequestDefinition(form, NO_ROLES.catalog).definition.match[0];
};
/** The text a sentence message puts before and after its control. */
const fragments = (message: (inputs: { input: string }) => string) =>
  message({ input: '\u0000' })
    .split('\u0000')
    .map((part) => part.trim());
const precedes = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

beforeEach(() => {
  // jsdom has no layout, and the select scrolls its chosen option into view.
  Element.prototype.scrollIntoView = vi.fn();
  onRemove.mockReset();
  changes.mockReset();
  autocomplete.mockReset().mockResolvedValue(makeApiResponse(200, { results: [{ label: '/projects/alpha' }] }));
  users.mockReset().mockResolvedValue(makeApiResponse(200, { users: [] }));
});

describe('FeedConditionRow', () => {
  it('takes a keyword with its length and how it is searched', () => {
    renderRow({ id: 'c1', kind: 'text', query: '' });
    const input = screen.getByRole('textbox', { name: m['feeds.builder.keyword_label']() });

    fireEvent.change(input, { target: { value: 'release' } });

    expect(lastChange()).toEqual({ id: 'c1', kind: 'text', query: 'release' });
    expect(input).toHaveAttribute('maxLength', String(FEED_LIMITS.maxTextQueryLength));
    expect(input).toHaveAccessibleDescription(m['feeds.builder.keyword_help']());
    expect(screen.getByText(`7 / ${FEED_LIMITS.maxTextQueryLength}`)).toBeInTheDocument();
  });

  it('shows why the keyword was refused', () => {
    renderRow({ id: 'c1', kind: 'text', query: '' }, m['feeds.validation.keyword']({ max: 200 }));

    const input = screen.getByRole('textbox', { name: m['feeds.builder.keyword_label']() });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(m['feeds.validation.keyword']({ max: 200 }))).toBeInTheDocument();
  });

  it('groups a path condition under its name and offers paths for what is typed', async () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: [''] });
    expect(group(m['feeds.builder.add_path']())).toHaveAttribute('data-condition-row');
    expect(screen.getByRole('button', { name: m['feeds.builder.remove_condition_named']({ name: m['feeds.builder.add_path']() }) })).toBeInTheDocument();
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
      roles: [],
    });
    const removes = () => screen.queryAllByRole('button', { name: m['feeds.builder.remove_user']() });

    fireEvent.click(removes()[1]);
    expect(removes()[0]).toHaveFocus();
    fireEvent.click(removes()[0]);
    expect(screen.getByRole('button', { name: m['feeds.builder.people_add']() })).toHaveFocus();
  });

  it('chooses people or the person viewing', () => {
    renderRow({ id: 'c1', kind: 'author', users: [{ id: 's1', user: null }], viewer: false, roles: [] });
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

  it.each<[string, FeedFormCondition, (inputs: { input: string }) => string, () => HTMLElement]>([
    [
      'a keyword',
      { id: 'c1', kind: 'text', query: '' },
      m['feeds.builder.keyword_contains'],
      () => screen.getByRole('textbox', { name: m['feeds.builder.keyword_label']() }),
    ],
    [
      'an update period',
      { id: 'c1', kind: 'updatedAt', start: 'within', within: { n: '7', unit: 'd' }, after: '', before: '' },
      m['feeds.builder.time_period_updated'],
      () => screen.getByLabelText(m['feeds.builder.time_number']()),
    ],
    [
      'a creation period',
      { id: 'c1', kind: 'createdAt', start: 'within', within: { n: '7', unit: 'd' }, after: '', before: '' },
      m['feeds.builder.time_period_created'],
      () => screen.getByLabelText(m['feeds.builder.time_number']()),
    ],
    [
      'the smallest depth',
      { id: 'c1', kind: 'depth', min: '', max: '' },
      m['feeds.builder.depth_from'],
      () => screen.getByLabelText(m['feeds.builder.depth_min']()),
    ],
    [
      'the largest depth',
      { id: 'c1', kind: 'depth', min: '', max: '' },
      m['feeds.builder.depth_to'],
      () => screen.getByLabelText(m['feeds.builder.depth_max']()),
    ],
  ])('words %s as a sentence around its control', (_label, initial, message, control) => {
    renderRow(initial);
    const [lead, tail] = fragments(message);

    expect(lead || tail).toBeTruthy();
    if (lead) expect(precedes(screen.getByText(lead), control())).toBe(true);
    if (tail) expect(precedes(control(), screen.getByText(tail))).toBe(true);
  });

  it.each<[string, FeedFormCondition]>([
    ['an author', { id: 'c1', kind: 'author', users: [], viewer: true, roles: [] }],
    ['a last updater', { id: 'c1', kind: 'lastUpdater', users: [], viewer: true }],
  ])('ends the sentence of %s after the controls that choose people', (_label, initial) => {
    renderRow(initial);

    expect(precedes(screen.getByRole('button', { name: m['feeds.builder.people_add']() }), screen.getByText(m['feeds.builder.people_any']()))).toBe(true);
  });

  it('switches between a period and dates without losing either', () => {
    renderRow({ id: 'c1', kind: 'createdAt', start: 'within', within: { n: '30', unit: 'd' }, after: '', before: '2026-03-01T00:00:00Z' });
    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.time_datetime_mode']() }));
    const after = screen.getByLabelText(m['feeds.builder.time_start_after']());

    expect(lastChange()).toMatchObject({ start: 'none', within: { n: '30' }, before: '2026-03-01T00:00:00Z' });
    expect(sentClause()).toEqual({ field: 'createdAt', before: '2026-03-01T00:00:00Z' });
    expect(after).toHaveFocus();
    fireEvent.change(after, { target: { value: '2026-02-03T04:05:06' } });
    expect(lastChange().start).toBe('after');
    expect(sentClause()).toEqual({ field: 'createdAt', after: lastChange().after, before: '2026-03-01T00:00:00Z' });
    fireEvent.change(after, { target: { value: '' } });
    expect(lastChange().start).toBe('none');
    expect(sentClause()).toEqual({ field: 'createdAt', before: '2026-03-01T00:00:00Z' });
    fireEvent.change(after, { target: { value: '2026-02-03T04:05:06' } });

    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.time_period_mode']() }));
    expect(lastChange()).toMatchObject({ start: 'within', within: { n: '30' }, before: '2026-03-01T00:00:00Z' });
    expect(lastChange().after).not.toBe('');
    expect(sentClause()).toEqual({ field: 'createdAt', after: { within: '30d' }, before: '2026-03-01T00:00:00Z' });
    expect(screen.getByLabelText(m['feeds.builder.time_number']())).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.time_datetime_mode']() }));
    expect(lastChange().start).toBe('after');
    expect(sentClause()).toEqual({ field: 'createdAt', after: lastChange().after, before: '2026-03-01T00:00:00Z' });
  });

  it('lists the end of a period only for a condition that has one, and keeps it while it is emptied', () => {
    const { unmount } = renderRow({ id: 'c1', kind: 'updatedAt', start: 'within', within: { n: '7', unit: 'd' }, after: '', before: '' });
    expect(screen.queryByLabelText(m['feeds.builder.time_before']())).not.toBeInTheDocument();
    unmount();

    renderRow({ id: 'c1', kind: 'updatedAt', start: 'within', within: { n: '7', unit: 'd' }, after: '', before: '2026-03-01T00:00:00Z' });
    fireEvent.change(screen.getByLabelText(m['feeds.builder.time_before']()), { target: { value: '' } });
    expect(lastChange().before).toBe('');
    expect(screen.getByLabelText(m['feeds.builder.time_before']())).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.time_datetime_mode']() }));
    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.time_period_mode']() }));
    expect(screen.queryByLabelText(m['feeds.builder.time_before']())).not.toBeInTheDocument();
  });

  it.each<[string, FeedFormCondition]>([
    ['an editable row', { id: 'c1', kind: 'depth', min: '1', max: '' }],
    ['a locked row', { id: 'c1', kind: 'locked', raw: {}, reason: 'unknown' }],
  ])('outlines %s that keeps the conditions from being saved', (_label, row) => {
    renderRow(row, undefined, undefined, 'why');
    const flagged = document.querySelector('[data-condition-blocked]');

    expect(flagged).toHaveClass('ring-destructive');
    expect(flagged).toHaveAttribute('aria-describedby', 'why');
    expect(document.querySelector('[data-remove-condition]')).toHaveAttribute('aria-describedby', 'why');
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
    const raw = { field: 'commenter', query: 'secret' };
    renderRow({ id: 'c1', kind: 'locked', raw, reason: 'unknown' });

    const row = group(m['feeds.builder.conditions']());
    expect(screen.getByText(m['feeds.builder.locked_condition']())).toBeInTheDocument();
    expect(row.querySelectorAll('input, select, textarea, [role="combobox"]')).toHaveLength(0);
    expect(screen.queryByText('secret')).not.toBeInTheDocument();
    await act(async () => fireEvent.click(removeCondition('conditions')));
    expect(onRemove).toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
  });

  const [DESIGN, PLATFORM] = FEED_ROLES;
  const choices = (patch: Partial<FeedRoleChoices> = {}): FeedRoleChoices => ({ ...NO_ROLES, catalog: makeRoleSchemaResponse(), ...patch });
  const authorRow = (roles: Extract<FeedFormCondition, { kind: 'author' }>['roles']): FeedFormCondition => ({
    id: 'c1',
    kind: 'author',
    users: [],
    viewer: false,
    roles,
  });
  const roleSelect = () => screen.getByRole('combobox', { name: m['feeds.roles.add']() });
  const removeRole = (name: string) => screen.getByRole('button', { name: m['feeds.roles.remove']({ name }) });

  it('adds roles from the keyboard, never the same one twice', async () => {
    renderRow(authorRow([DESIGN]), undefined, choices());

    fireEvent.keyDown(roleSelect(), { key: 'Enter' });
    expect(screen.queryByRole('option', { name: DESIGN.name })).not.toBeInTheDocument();
    await act(async () => fireEvent.keyDown(screen.getByRole('option', { name: PLATFORM.name }), { key: 'Enter' }));

    expect(lastChange().roles).toEqual([DESIGN, PLATFORM]);
    expect(roleSelect()).toBeDisabled();
  });

  it('stops at the cap', () => {
    renderRow(authorRow(Array.from({ length: FEED_LIMITS.maxValuesPerCondition }, (_, i) => ({ id: `r${i}`, name: `R${i}` }))), undefined, choices());

    expect(roleSelect()).toBeDisabled();
  });

  it('shows the latest name, marks what cannot be selected, and lets either be removed', () => {
    renderRow(authorRow([{ id: DESIGN.id, name: 'Old name' }, { hidden: true }]), undefined, choices());

    expect(screen.getByText(DESIGN.name)).toBeInTheDocument();
    expect(screen.queryByText('Old name')).not.toBeInTheDocument();
    fireEvent.click(removeRole(m['feeds.roles.hidden']()));
    expect(lastChange().roles).toEqual([{ id: DESIGN.id, name: 'Old name' }]);
    fireEvent.click(removeRole(DESIGN.name));
    expect(lastChange().roles).toEqual([]);
  });

  it('keeps the focus in the row when a role is removed while none can be added', () => {
    renderRow(authorRow([DESIGN, PLATFORM]), undefined, choices({ pending: true }));

    fireEvent.click(removeRole(DESIGN.name));
    expect(removeRole(PLATFORM.name)).toHaveFocus();
    fireEvent.click(removeRole(PLATFORM.name));
    expect(removeCondition('add_author')).toHaveFocus();
  });

  it('shows control characters in a role name as text', () => {
    renderRow(authorRow([DESIGN]), undefined, choices({ catalog: makeRoleSchemaResponse([{ id: DESIGN.id, name: 'a\u009bb' }]) }));

    expect(screen.getByText('a\\u009bb')).toBeInTheDocument();
  });

  it.each([
    ['nothing to select', { catalog: makeRoleSchemaResponse([]) }, m['feeds.roles.empty']()],
    ['no page access policies', { catalog: makeFeedSchemaResponse() }, m['feeds.roles.unavailable']()],
    ['a failed read', { catalog: undefined, failed: true }, m['feeds.roles.load_error']()],
    ['a read in flight', { pending: true }, undefined],
  ] as const)('does not add a role with %s', (_label, patch, note) => {
    const retry = vi.fn();
    renderRow(authorRow([]), undefined, choices({ ...patch, retry }));

    expect(roleSelect()).toBeDisabled();
    if (note) expect(screen.getByText(note)).toBeInTheDocument();
    if ('failed' in patch) {
      fireEvent.click(screen.getByRole('button', { name: m['common.retry']() }));
      expect(retry).toHaveBeenCalled();
    }
  });

  it('ties a role error to the role select instead of the people controls', () => {
    const error = m['feeds.validation.role_unavailable']();
    renderRow(authorRow([{ hidden: true }]), error, choices());

    expect(roleSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(roleSelect()).toHaveAccessibleDescription(error);
    expect(screen.getByRole('checkbox', { name: m['feeds.builder.viewer']() })).not.toHaveAttribute('aria-invalid');
  });

  it('leads a role error to the chip to remove while no role can be added', () => {
    const error = m['feeds.validation.role_unavailable']();
    renderRow(authorRow([DESIGN, { hidden: true }]), error, choices({ pending: true }));

    expect(roleSelect()).not.toHaveAttribute('aria-invalid');
    const remove = removeRole(m['feeds.roles.hidden']());
    expect(remove).toHaveAttribute('data-error-focus');
    expect(remove).toHaveAccessibleDescription(error);
    expect(removeRole(DESIGN.name)).not.toHaveAttribute('data-error-focus');
  });

  it('offers no role on a last-updater condition', () => {
    renderRow({ id: 'c1', kind: 'lastUpdater', users: [], viewer: false }, undefined, choices());

    expect(screen.queryByRole('combobox', { name: m['feeds.roles.add']() })).not.toBeInTheDocument();
  });
});
