import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import type { PickerUser, UserSource } from '@/lib/user-picker-sources';
import { type ResolvedUser, UserPicker, useKnownUsers, userText } from './user-picker';

const user = (id: string, name: string): PickerUser => ({ _id: id.repeat(24), name, username: name.toLowerCase(), image: null });
const ANN = user('1', 'Ann');
const BEN = user('2', 'Ben');
const CAT = user('3', 'Cat');
const USERS = [ANN, BEN, CAT];

const search = vi.fn(async (q: string) => USERS.filter((u) => u.name.toLowerCase().includes(q.toLowerCase())));
const source: UserSource = { queryKey: ['test'], matchesEmail: false, search };
const resolve = (id: string): ResolvedUser => {
  const found = USERS.find((u) => u._id === id);
  return found ? { state: 'found', user: found } : { state: 'unknown' };
};

function Harness({ taken, onSubmit, inSheet = false }: { taken?: ReadonlySet<string>; onSubmit?: () => void; inSheet?: boolean }) {
  const [value, setValue] = useState('');
  const [open, setOpen] = useState(true);
  const picker = (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit?.();
      }}
    >
      <UserPicker source={source} value={value} resolve={resolve} takenIds={taken} ariaLabel="search" onChange={(u) => setValue(u?._id ?? '')} />
      <output data-testid="value">{value}</output>
      <button type="button">elsewhere</button>
    </form>
  );
  if (!inSheet) return picker;
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent data-testid="sheet">
        <SheetTitle>t</SheetTitle>
        <SheetDescription>d</SheetDescription>
        {picker}
      </SheetContent>
    </Sheet>
  );
}

const renderPicker = (props: Parameters<typeof Harness>[0] = {}) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Harness {...props} />
    </QueryClientProvider>,
  );

const field = () => screen.getByRole('combobox', { name: 'search' });
const typeAndWait = async (text: string) => {
  fireEvent.change(field(), { target: { value: text } });
  return screen.findByRole('listbox', { name: m['user_picker.results']() });
};
const activeName = () => {
  const id = field().getAttribute('aria-activedescendant');
  return id ? document.getElementById(id)?.textContent : null;
};

beforeEach(() => {
  search.mockClear();
  Element.prototype.scrollIntoView ??= vi.fn();
  Element.prototype.hasPointerCapture ??= vi.fn(() => false);
  Element.prototype.releasePointerCapture ??= vi.fn();
});

describe('UserPicker as a combobox', () => {
  it('opens the results in a list under the field, outside the flow of the field itself', async () => {
    renderPicker();
    const list = await typeAndWait('a');
    expect(field()).toHaveAttribute('aria-expanded', 'true');
    expect(field()).toHaveAttribute('aria-controls', list.id);
    // The list is portaled over the page, not rendered inside the field's container.
    expect(field().parentElement?.parentElement?.contains(list)).toBe(false);
    // Each result shows the avatar, the name and the @username.
    const ann = within(list).getByRole('option', { name: /Ann/ });
    expect(ann).toHaveTextContent('@ann');
    expect(within(ann).getByLabelText('Ann')).toBeInTheDocument();
  });

  it('walks the results with the arrow keys, skips a taken user, wraps, and picks with Enter without submitting the form', async () => {
    const onSubmit = vi.fn();
    renderPicker({ taken: new Set([BEN._id]), onSubmit });
    await typeAndWait('n');
    // "n" matches Ann and Ben; Ben is taken, so Ann is the only stop.
    expect(activeName()).toMatch(/Ann/);
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(activeName()).toMatch(/Ann/);

    fireEvent.change(field(), { target: { value: 'a' } });
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('a', expect.any(Number)));
    await screen.findByRole('option', { name: /Cat/ });
    expect(activeName()).toMatch(/Ann/);
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(activeName()).toMatch(/Cat/);
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(activeName()).toMatch(/Ann/);
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(activeName()).toMatch(/Cat/);
    expect(screen.getByRole('option', { name: /Cat/ })).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(screen.getByTestId('value')).toHaveTextContent(CAT._id);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('keeps Enter from submitting the form while the field is empty or a search is still waiting to run', () => {
    renderPicker();
    // jsdom does not submit a form on Enter, so the cancelled keydown is what keeps a browser from submitting.
    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(false);
    fireEvent.change(field(), { target: { value: 'a' } });
    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(false);
    expect(screen.getByTestId('value')).toHaveTextContent('');
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves the Enter and arrow keys of an IME composition to the IME (%o)', async (ime) => {
    const onSubmit = vi.fn();
    renderPicker({ onSubmit });
    await typeAndWait('a');
    expect(activeName()).toMatch(/Ann/);

    fireEvent.keyDown(field(), { key: 'ArrowDown', ...ime });
    expect(activeName()).toMatch(/Ann/);

    // Still cancelled, so the confirming Enter cannot submit the form around the field.
    expect(fireEvent.keyDown(field(), { key: 'Enter', ...ime })).toBe(false);
    expect(screen.getByTestId('value')).toBeEmptyDOMElement();
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('picks with a click, and a taken user cannot be clicked', async () => {
    renderPicker({ taken: new Set([BEN._id]) });
    const list = await typeAndWait('n');
    const ben = within(list).getByRole('option', { name: /Ben/ });
    expect(ben).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(ben);
    expect(screen.getByTestId('value')).toBeEmptyDOMElement();
    fireEvent.click(within(list).getByRole('option', { name: /Ann/ }));
    expect(screen.getByTestId('value')).toHaveTextContent(ANN._id);
  });

  it('closes on Escape and on a click outside, and reopens on typing', async () => {
    renderPicker();
    await typeAndWait('a');
    fireEvent.keyDown(field(), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(field()).toHaveAttribute('aria-expanded', 'false');

    await typeAndWait('an');
    // A press inside the field keeps the list; one elsewhere closes it.
    fireEvent.pointerDown(field());
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'elsewhere' }));
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(field()).toHaveValue('an');
  });

  it('closes only the list on Escape inside a Sheet, leaving the Sheet open', async () => {
    renderPicker({ inSheet: true });
    await typeAndWait('a');
    act(() => {
      fireEvent.keyDown(field(), { key: 'Escape' });
    });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(screen.getByTestId('sheet')).toBeInTheDocument();
  });

  it('shows the picked user compactly with avatar and name, and choosing again returns to a focused search field', async () => {
    renderPicker();
    const list = await typeAndWait('ben');
    fireEvent.click(within(list).getByRole('option', { name: /Ben/ }));
    const chosen = screen.getByTestId('user-picker-chosen');
    expect(chosen).toHaveTextContent('Ben');
    expect(within(chosen).getByLabelText('Ben')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();

    fireEvent.click(within(chosen).getByRole('button', { name: m['user_picker.change']() }));
    expect(screen.getByTestId('value')).toBeEmptyDOMElement();
    expect(field()).toHaveFocus();
    expect(field()).toHaveValue('');
  });
});

describe('useKnownUsers', () => {
  it('names an id from the map the server sent, remembers a pick, and leaves any other id unknown', () => {
    const named = { [ANN._id]: { name: 'Ann', username: 'ann' } };
    const { result } = renderHook(() => useKnownUsers(named));
    expect(result.current.resolve(ANN._id)).toEqual({ state: 'found', user: { _id: ANN._id, name: 'Ann', username: 'ann' } });
    expect(result.current.resolve(BEN._id)).toEqual({ state: 'unknown' });
    expect(userText(result.current.resolve(BEN._id), BEN._id)).toBe(m['user_picker.unknown_user']({ id: BEN._id }));

    act(() => result.current.remember(BEN));
    expect(result.current.resolve(BEN._id)).toEqual({ state: 'found', user: BEN });
    expect(userText(result.current.resolve(BEN._id), BEN._id)).toBe('Ben (@ben)');
  });

  it('names a deleted user with the shared label alone, distinct from an unknown id', () => {
    const named = { [ANN._id]: { name: '', username: '', deleted: true as const } };
    const { result } = renderHook(() => useKnownUsers(named));
    expect(userText(result.current.resolve(ANN._id), ANN._id)).toBe(m['users.deleted_user']());
    expect(userText(result.current.resolve(BEN._id), BEN._id)).toBe(m['user_picker.unknown_user']({ id: BEN._id }));
  });
});
