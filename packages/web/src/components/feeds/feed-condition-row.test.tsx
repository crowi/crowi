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

import * as m from '@paraglide/messages.js';
import { type FeedFormCondition, type FeedFormDefinition, type FeedFormUserSlot, toFeedRequestDefinition } from '@/lib/feed-definition';
import { FeedConditionRow, FeedPeopleChips, type FeedRoleChoices } from './feed-condition-row';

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
      resolve={resolveAll}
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
const addPeople = (name: string = m['feeds.builder.people_add']()) => fireEvent.click(screen.getByRole('button', { name }));
const addAuthors = () => addPeople(m['feeds.builder.people_roles_add']());
const removeValue = (name: string) => screen.getByRole('button', { name: m['feeds.builder.remove_value']({ name }) });
const removePath = (path: string) => screen.getByRole('button', { name: m['feeds.builder.path_remove']({ path }) });
const editPath = (path: string) => screen.queryByRole('button', { name: m['feeds.builder.path_edit']({ path }) });
const pathInputs = () => screen.queryAllByRole('textbox', { name: m['feeds.builder.path_value']() });
const person = (id: string, name: string) => ({ id: `slot-${id}`, user: { id, username: name.toLowerCase(), name } });
const resolveAll = (id: string) => ({ state: 'found' as const, user: { _id: id, username: `user-${id}`, name: `User ${id}` } });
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
    const long = `/${'a'.repeat(128)}`;
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: [long] });
    fireEvent.click(editPath(long) as HTMLElement);
    await act(() => new Promise((resolve) => setTimeout(resolve, 500)));

    expect(screen.getByRole('textbox')).toHaveFocus();
    expect(autocomplete).not.toHaveBeenCalled();
  });

  it('adds and removes path values', () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: ['/a'] });
    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.path_add']() }));
    expect(lastChange().values).toEqual(['/a', '']);
    expect(pathInputs()).toHaveLength(1);
    expect(pathInputs()[0]).toHaveFocus();

    fireEvent.click(removePath('/a'));
    expect(lastChange().values).toEqual(['']);
  });

  it('names the remove button of a blank path input after the field', () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: ['/a', ' '] });

    expect(removePath(m['feeds.builder.path_value']())).toBeInTheDocument();
  });

  it('focuses the empty input instead of adding a second one', () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: ['/a', ''] });
    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.path_add']() }));

    expect(changes).not.toHaveBeenCalled();
    expect(pathInputs()[0]).toHaveFocus();
  });

  it('turns a typed path into a chip on Enter, but not on the Enter that confirms a conversion', () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: [''] });
    const input = pathInputs()[0];
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '/日報' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(pathInputs()).toHaveLength(1);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(pathInputs()).toHaveLength(0);
    expect(editPath('/日報')).toHaveTextContent('/日報');
    expect(screen.getByRole('button', { name: m['feeds.builder.path_add']() })).toHaveFocus();
  });

  it('turns a picked suggestion into a chip', async () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: [''] });
    const input = pathInputs()[0];
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '/proj' } });
    fireEvent.click(await screen.findByRole('button', { name: '/projects/alpha' }, { timeout: 2000 }));

    expect(lastChange().values).toEqual(['/projects/alpha']);
    expect(editPath('/projects/alpha')).toBeInTheDocument();
    expect(pathInputs()).toHaveLength(0);
  });

  it('makes a chip when the focus leaves the paths, after the click that moved it', async () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: ['', ''] });
    const input = pathInputs()[0];
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '/a' } });

    fireEvent.mouseDown(document.body);
    act(() => input.blur());
    expect(pathInputs()).toHaveLength(2);
    await act(async () => {
      fireEvent.mouseUp(document.body);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(editPath('/a')).toBeInTheDocument();
    expect(lastChange().values).toEqual(['/a']);
  });

  it('opens a chip for editing and shows a long path in full on hover', () => {
    const long = `/${'deep/'.repeat(40)}page`;
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: [long] });
    expect(editPath(long)).toHaveAttribute('title', long);
    expect(editPath(long)).toHaveClass('truncate');

    fireEvent.click(editPath(long) as HTMLElement);
    expect(pathInputs()[0]).toHaveValue(long);
    expect(pathInputs()[0]).toHaveFocus();
  });

  it('leads an unusable path to its chip', () => {
    renderRow({ id: 'c1', kind: 'path', op: 'prefix', values: ['/a'] }, 'bad path');

    expect(editPath('/a')).toHaveAttribute('data-error-focus');
    expect(editPath('/a')).toHaveAccessibleDescription('bad path');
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

    fireEvent.click(removePath('/c'));
    expect(removePath('/b')).toHaveFocus();
    fireEvent.click(removePath('/b'));
    expect(removePath('/a')).toHaveFocus();
    fireEvent.click(removePath('/a'));
    expect(screen.getByRole('button', { name: m['feeds.builder.path_add']() })).toHaveFocus();
    expect(pathInputs()).toHaveLength(1);
  });

  it('keeps the focus in the row when a person is removed', () => {
    renderRow({ id: 'c1', kind: 'author', users: [person('u1', 'One'), person('u2', 'Two')], viewer: false, roles: [] });

    fireEvent.click(removeValue('User u2'));
    expect(removeValue('User u1')).toHaveFocus();
    fireEvent.click(removeValue('User u1'));
    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toHaveFocus();
  });

  it('chooses the person viewing from the panel, and closes it on the add button', () => {
    renderRow({ id: 'c1', kind: 'author', users: [{ id: 's1', user: null }], viewer: false, roles: [] });
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: m['feeds.builder.people_add']() })).not.toBeInTheDocument();

    addAuthors();
    expect(screen.getByRole('combobox', { name: m['feeds.builder.people_add']() })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.viewer']() }));

    expect(lastChange().viewer).toBe(true);
    expect(screen.queryByRole('combobox', { name: m['feeds.builder.people_add']() })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toHaveFocus();
    addAuthors();
    expect(screen.queryByText(m['feeds.builder.viewer_help']())).not.toBeInTheDocument();
  });

  it('closes the panel on Escape and returns to the add button', () => {
    renderRow({ id: 'c1', kind: 'lastUpdater', users: [], viewer: false });
    addPeople();
    fireEvent.keyDown(screen.getByRole('combobox', { name: m['feeds.builder.people_add']() }), { key: 'Escape' });

    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: m['feeds.builder.people_add']() })).toHaveFocus();
  });

  it('keeps the panel open on the Escape that cancels a conversion', () => {
    renderRow({ id: 'c1', kind: 'lastUpdater', users: [], viewer: false });
    addPeople();
    const search = screen.getByRole('combobox', { name: m['feeds.builder.people_add']() });
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(search, { key: 'Escape', keyCode: 229 });

    expect(search).toBeInTheDocument();
  });

  it('fills the first empty slot with a picked person and sends the same clause as before', async () => {
    users.mockResolvedValue(makeApiResponse(200, { users: [{ _id: 'u7', username: 'ito', name: 'Ito' }] }));
    renderRow({ id: 'c1', kind: 'author', users: [{ id: 's1', user: null }], viewer: false, roles: [] });
    addAuthors();
    const search = screen.getByRole('combobox', { name: m['feeds.builder.people_add']() });
    fireEvent.change(search, { target: { value: 'ito' } });
    fireEvent.click(await screen.findByRole('option', { name: /Ito/ }, { timeout: 2000 }));

    expect(lastChange().users).toEqual([{ id: 's1', user: { id: 'u7', username: 'ito', name: 'Ito' } }]);
    expect(sentClause()).toEqual({ field: 'author', users: ['ito'] });
    expect(screen.queryByRole('combobox', { name: m['feeds.builder.people_add']() })).not.toBeInTheDocument();
  });

  it('disables the add button only once people and roles are both full', () => {
    const max = FEED_LIMITS.maxValuesPerCondition;
    const people = Array.from({ length: max }, (_, i) => person(`p${i}`, `P${i}`));
    const { unmount } = renderRow({ id: 'c1', kind: 'author', users: people, viewer: false, roles: [] });
    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toBeEnabled();
    addAuthors();
    expect(screen.queryByRole('combobox', { name: m['feeds.builder.people_add']() })).not.toBeInTheDocument();
    unmount();

    renderRow({ id: 'c1', kind: 'author', users: people, viewer: false, roles: Array.from({ length: max }, (_, i) => ({ id: `r${i}`, name: `R${i}` })) });
    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toBeDisabled();
  });

  it('marks a deleted person and lets them be removed or replaced', () => {
    renderRow({ id: 'c1', kind: 'lastUpdater', users: [{ id: 's1', user: { id: 'u9', username: '', name: '', deleted: true } }], viewer: false });

    const label = m['feeds.builder.deleted_user_chip']();
    expect(screen.getByText(label).parentElement).toHaveClass('ring-destructive');
    fireEvent.click(removeValue(label));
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

  it.each<[string, FeedFormCondition, () => string]>([
    ['an author', { id: 'c1', kind: 'author', users: [], viewer: true, roles: [] }, m['feeds.builder.people_roles_add']],
    ['a last updater', { id: 'c1', kind: 'lastUpdater', users: [], viewer: true }, m['feeds.builder.people_add']],
  ])('ends the sentence of %s after the controls that choose people', (_label, initial, addLabel) => {
    renderRow(initial);

    expect(precedes(screen.getByRole('button', { name: addLabel() }), screen.getByText(m['feeds.builder.people_any']()))).toBe(true);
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

  it('takes a depth range and kinds of page', async () => {
    const { unmount } = renderRow({ id: 'c1', kind: 'depth', min: '', max: '' });
    fireEvent.change(screen.getByLabelText(m['feeds.builder.depth_max']()), { target: { value: '3' } });
    expect(lastChange().max).toBe('3');
    unmount();

    renderRow({ id: 'c2', kind: 'type', in: [] });
    const add = () => screen.getByRole('button', { name: m['feeds.builder.type_add']() });
    const pick = async (name: string) => {
      fireEvent.keyDown(add(), { key: 'Enter' });
      await act(async () => fireEvent.click(screen.getByRole('menuitem', { name })));
    };
    await pick(m['feeds.builder.type_user']());
    expect(lastChange().in).toEqual(['user']);
    await pick(m['feeds.builder.type_public']());
    await pick(m['feeds.builder.type_portal']());
    expect(lastChange().in).toEqual(['user', 'public', 'portal']);
    expect(add()).toBeDisabled();
    expect(removeValue(m['feeds.builder.type_portal']())).toHaveFocus();

    fireEvent.click(removeValue(m['feeds.builder.type_public']()));
    expect(lastChange().in).toEqual(['user', 'portal']);
    expect(removeValue(m['feeds.builder.type_user']())).toHaveFocus();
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
  const openRoles = () => {
    addAuthors();
    return roleSelect();
  };
  const removeRole = (name: string) => screen.getByRole('button', { name: m['feeds.roles.remove']({ name }) });

  it('adds roles from the keyboard, never the same one twice', async () => {
    renderRow(authorRow([DESIGN]), undefined, choices());

    fireEvent.keyDown(openRoles(), { key: 'Enter' });
    expect(screen.queryByRole('option', { name: DESIGN.name })).not.toBeInTheDocument();
    await act(async () => fireEvent.keyDown(screen.getByRole('option', { name: PLATFORM.name }), { key: 'Enter' }));

    expect(lastChange().roles).toEqual([DESIGN, PLATFORM]);
    expect(openRoles()).toBeDisabled();
  });

  it('returns the focus to the add button after a role is picked', async () => {
    renderRow(authorRow([]), undefined, choices());

    fireEvent.keyDown(openRoles(), { key: 'Enter' });
    await act(async () => fireEvent.keyDown(screen.getByRole('option', { name: PLATFORM.name }), { key: 'Enter' }));
    // The select hands the focus back on a timer of its own.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toHaveFocus();
  });

  it('stops at the cap', () => {
    renderRow(authorRow(Array.from({ length: FEED_LIMITS.maxValuesPerCondition }, (_, i) => ({ id: `r${i}`, name: `R${i}` }))), undefined, choices());

    expect(openRoles()).toBeDisabled();
  });

  it('shows the latest name, marks what cannot be selected, and lets either be removed', () => {
    renderRow(authorRow([{ id: DESIGN.id, name: 'Old name' }, { hidden: true }]), undefined, choices());

    expect(screen.getByText(m['feeds.builder.role_chip']({ name: DESIGN.name }))).toBeInTheDocument();
    expect(screen.queryByText('Old name')).not.toBeInTheDocument();
    fireEvent.click(removeRole(m['feeds.roles.hidden']()));
    expect(lastChange().roles).toEqual([{ id: DESIGN.id, name: 'Old name' }]);
    fireEvent.click(removeRole(DESIGN.name));
    expect(lastChange().roles).toEqual([]);
  });

  it('keeps the focus in the row when a role is removed while none can be added', () => {
    renderRow(authorRow([DESIGN, PLATFORM]), undefined, choices({ pending: true }));

    fireEvent.click(removeRole(DESIGN.name));
    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toHaveFocus();
    fireEvent.click(removeRole(PLATFORM.name));
    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toHaveFocus();
  });

  it('shows control characters in a role name as text', () => {
    renderRow(authorRow([DESIGN]), undefined, choices({ catalog: makeRoleSchemaResponse([{ id: DESIGN.id, name: 'a\u009bb' }]) }));

    expect(screen.getByText(m['feeds.builder.role_chip']({ name: 'a\\u009bb' }))).toBeInTheDocument();
  });

  it.each([
    ['nothing to select', { catalog: makeRoleSchemaResponse([]) }, m['feeds.roles.empty']()],
    ['no page access policies', { catalog: makeFeedSchemaResponse() }, m['feeds.roles.unavailable']()],
    ['a failed read', { catalog: undefined, failed: true }, m['feeds.roles.load_error']()],
    ['a read in flight', { pending: true }, undefined],
  ] as const)('does not add a role with %s', (_label, patch, note) => {
    const retry = vi.fn();
    renderRow(authorRow([]), undefined, choices({ ...patch, retry }));

    if (note) expect(screen.getByText(note)).toBeInTheDocument();
    expect(openRoles()).toBeDisabled();
    if ('failed' in patch) {
      fireEvent.click(screen.getByRole('button', { name: m['common.retry']() }));
      expect(retry).toHaveBeenCalled();
    }
  });

  it('leads a role error to the chip to remove instead of the people controls', () => {
    const error = m['feeds.validation.role_unavailable']();
    renderRow(authorRow([DESIGN, { hidden: true }]), error, choices({ pending: true }));

    const remove = removeRole(m['feeds.roles.hidden']());
    expect(remove).toHaveAttribute('data-error-focus');
    expect(remove).toHaveAccessibleDescription(error);
    expect(removeRole(DESIGN.name)).not.toHaveAttribute('data-error-focus');
    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).not.toHaveAttribute('data-error-focus');
  });

  it('leads another error of the row to the add button', () => {
    renderRow(authorRow([]), 'pick someone', choices());
    const add = screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() });

    expect(add).toHaveAttribute('data-error-focus');
    expect(add).toHaveAccessibleDescription('pick someone');
  });

  it('explains the viewer condition under the conditions that leave pages out', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FeedConditionRow
          row={{ id: 'c1', kind: 'author', users: [], viewer: true, roles: [] }}
          limits={{ ...FEED_LIMITS }}
          withinUnits={['d']}
          resolve={resolveAll}
          remember={() => {}}
          roleChoices={NO_ROLES}
          excluding
          onRemove={onRemove}
          onChange={changes}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText(m['feeds.builder.viewer_exclude_help']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.builder.people_any']())).not.toBeInTheDocument();
  });

  it('offers no role on a last-updater condition', () => {
    renderRow({ id: 'c1', kind: 'lastUpdater', users: [], viewer: false }, undefined, choices());
    addPeople();

    expect(screen.queryByRole('combobox', { name: m['feeds.roles.add']() })).not.toBeInTheDocument();
  });
});

describe('FeedPeopleChips with a total limit', () => {
  const longName = 'n'.repeat(200);
  const slot = (n: number) => ({ id: `slot-${n}`, user: { id: `u${n}`, username: `user${n}`, name: n === 0 ? longName : `User ${n}` } });

  function Chips({ count, roleChoices = NO_ROLES }: { count: number; roleChoices?: FeedRoleChoices }) {
    const [users, setUsers] = useState<FeedFormUserSlot[]>(() => Array.from({ length: count }, (_, i) => slot(i)));
    return (
      <div style={{ width: 320 }}>
        <FeedPeopleChips
          users={users}
          roles={[]}
          limits={{ ...FEED_LIMITS }}
          totalLimit={FEED_LIMITS.maxAudience}
          addLabel={m['feeds.builder.people_roles_add']()}
          aria={{}}
          resolve={(id) => {
            const user = users.find((s) => s.user?.id === id)?.user;
            return { state: 'found', user: { _id: id, username: user?.username ?? id, name: user?.name ?? id } };
          }}
          remember={() => {}}
          roleChoices={roleChoices}
          onUsersChange={setUsers}
          onRolesChange={() => {}}
        />
      </div>
    );
  }
  const renderChips = (count: number, roleChoices?: FeedRoleChoices) =>
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Chips count={count} roleChoices={roleChoices} />
      </QueryClientProvider>,
    );
  const add = () => screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() });

  it('stops adding at the limit, keeps long names inside their chip and takes one out by keyboard', () => {
    renderChips(FEED_LIMITS.maxAudience);
    expect(add()).toBeDisabled();
    expect(screen.getByTitle(longName)).toHaveClass('min-w-0', 'truncate');
    expect(screen.getByTitle(longName).parentElement).toHaveClass('min-w-0', 'max-w-full');

    const remove = removeValue('User 2');
    remove.focus();
    expect(remove.tagName).toBe('BUTTON');
    fireEvent.click(remove);

    expect(add()).toBeEnabled();
    expect(removeValue('User 1')).toHaveFocus();
  });

  it('opens on a wiki without roles, says why, and closes on Escape', () => {
    renderChips(1, { catalog: makeFeedSchemaResponse(), pending: false, failed: false, retry: () => {} });
    expect(screen.getByText(m['feeds.roles.unavailable']())).toBeInTheDocument();

    addAuthors();
    const panel = screen.getByRole('group', { name: m['feeds.builder.people_roles_add']() });
    expect(screen.getByRole('combobox', { name: m['feeds.roles.add']() })).toBeDisabled();
    fireEvent.keyDown(panel, { key: 'Escape' });

    expect(screen.queryByRole('group', { name: m['feeds.builder.people_roles_add']() })).toBeNull();
    expect(add()).toHaveFocus();
  });
});
