/* eslint-disable @next/next/no-html-link-for-pages -- the guard handles any anchor, so the fixtures are plain ones. */
import { m } from '@paraglide/messages.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnsavedChangesGuard, type UnsavedChangesGuardProps } from './unsaved-changes-guard';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

function renderGuard(props: Partial<UnsavedChangesGuardProps> = {}, children?: React.ReactNode) {
  const onSave = vi.fn();
  const view = (next: Partial<UnsavedChangesGuardProps>) => (
    <>
      <a href="/elsewhere?q=1#part">leave</a>
      {children}
      <UnsavedChangesGuard dirty onSave={onSave} {...next} />
    </>
  );
  const { rerender, unmount } = render(view(props));
  return { onSave, unmount, update: (next: Partial<UnsavedChangesGuardProps>) => rerender(view(next)) };
}

const link = (name = 'leave') => screen.getByRole('link', { name, hidden: true });
/** True when the click was left to the browser. */
const click = (element: Element, init?: MouseEventInit) => fireEvent.click(element, init);
const dialog = () => screen.queryByRole('alertdialog');
const button = (name: string) => screen.getByRole('button', { name });

const unload = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event;
};

describe('UnsavedChangesGuard: in-app links', () => {
  it('holds a plain click on a link to another URL and shows the dialog', () => {
    renderGuard(
      {},
      <a href="/nested">
        <span>inner</span>
      </a>,
    );

    expect(click(screen.getByText('inner'))).toBe(false);
    expect(dialog()).not.toBeNull();
    expect(push).not.toHaveBeenCalled();
  });

  it('also holds a link that only changes the query of the current URL', () => {
    renderGuard({}, <a href="?tab=2">tab</a>);

    expect(click(link('tab'))).toBe(false);
    expect(dialog()).not.toBeNull();
  });

  it.each<[string, MouseEventInit]>([
    ['with the meta key', { metaKey: true }],
    ['with the ctrl key', { ctrlKey: true }],
    ['with the shift key', { shiftKey: true }],
    ['with the alt key', { altKey: true }],
    ['with the middle button', { button: 1 }],
  ])('leaves a click %s alone', (_name, init) => {
    renderGuard();

    expect(click(link(), init)).toBe(true);
    expect(dialog()).toBeNull();
  });

  it.each<[string, React.ReactNode]>([
    [
      'a new-tab target',
      <a key="a" href="/x" target="_blank">
        other
      </a>,
    ],
    [
      'a download',
      <a key="a" href="/x" download>
        other
      </a>,
    ],
    [
      'another origin',
      <a key="a" href="https://example.com/x">
        other
      </a>,
    ],
    [
      'the current URL',
      <a key="a" href={window.location.pathname}>
        other
      </a>,
    ],
    [
      'a hash only',
      <a key="a" href="#section">
        other
      </a>,
    ],
  ])('leaves a link with %s alone', (_name, anchor) => {
    renderGuard({}, anchor);

    expect(click(link('other'))).toBe(true);
    expect(dialog()).toBeNull();
  });

  it('holds a link whose target is _self', () => {
    renderGuard(
      {},
      <a href="/x" target="_self">
        self
      </a>,
    );

    expect(click(link('self'))).toBe(false);
  });

  it('leaves a click somebody already prevented, and buttons that navigate by themselves', () => {
    const prevent = (event: Event) => event.preventDefault();
    renderGuard({}, <button type="button">push</button>);

    fireEvent.click(button('push'));
    expect(dialog()).toBeNull();

    window.addEventListener('click', prevent, true);
    try {
      click(link());
    } finally {
      window.removeEventListener('click', prevent, true);
    }
    expect(dialog()).toBeNull();
  });

  it('does nothing while there is nothing to lose', () => {
    renderGuard({ dirty: false });

    expect(click(link())).toBe(true);
    expect(dialog()).toBeNull();
  });

  it('does not reopen by itself when the form turns dirty again', () => {
    const { update } = renderGuard();
    click(link());

    update({ dirty: false });
    update({ dirty: true });

    expect(dialog()).toBeNull();
  });
});

describe('UnsavedChangesGuard: the three choices', () => {
  it.each<[string, () => void]>([
    ['keep editing', () => fireEvent.click(button(m['edit.unsaved_action_keep_editing']()))],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })],
  ])('stays and returns focus to the pressed link after %s', async (_name, close) => {
    const { onSave } = renderGuard();
    // The click does not focus the link, as in Safari.
    click(link());

    close();

    await waitFor(() => expect(link()).toHaveFocus());
    expect(dialog()).toBeNull();
    expect(push).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('goes to the pressed destination on discard without returning focus to the link', async () => {
    const { onSave } = renderGuard();
    click(link());

    fireEvent.click(button(m['edit.unsaved_action_discard']()));

    expect(push).toHaveBeenCalledExactlyOnceWith('/elsewhere?q=1#part');
    expect(onSave).not.toHaveBeenCalled();
    await waitFor(() => expect(dialog()).toBeNull());
    await new Promise((resolve) => setTimeout(resolve));
    expect(link()).not.toHaveFocus();
  });

  it('closes and saves on save, leaving the focus the save moved where it is', async () => {
    const { onSave } = renderGuard({}, <input aria-label="invalid" />);
    onSave.mockImplementation(() => queueMicrotask(() => screen.getByLabelText('invalid').focus()));
    click(link());

    fireEvent.click(button(m['edit.unsaved_action_save']()));

    expect(onSave).toHaveBeenCalledOnce();
    expect(push).not.toHaveBeenCalled();
    await waitFor(() => expect(dialog()).toBeNull());
    await new Promise((resolve) => setTimeout(resolve));
    expect(screen.getByLabelText('invalid')).toHaveFocus();
  });

  it('disables all three while a save is in flight', () => {
    renderGuard({ isSaving: true });
    click(link());

    for (const name of [m['edit.unsaved_action_keep_editing'](), m['edit.unsaved_action_discard'](), m['edit.unsaved_action_save']()]) {
      expect(button(name)).toBeDisabled();
    }
  });

  it('uses its own wording by default and the given one when passed', () => {
    const { update } = renderGuard();
    click(link());
    expect(screen.getByRole('alertdialog')).toHaveAccessibleName(m['unsaved.title']());
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(m['unsaved.description']());

    update({ title: 'Own title', description: 'Own description' });

    expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Own title');
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription('Own description');
  });
});

describe('UnsavedChangesGuard: closing the tab', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks through the window only while dirty, and stops when clean or unmounted', () => {
    const onDocument = vi.spyOn(document, 'addEventListener');
    const { update, unmount } = renderGuard({ dirty: false });
    expect(unload().defaultPrevented).toBe(false);

    update({ dirty: true });
    expect(unload().defaultPrevented).toBe(true);
    expect(onDocument.mock.calls.map(([type]) => type)).not.toContain('beforeunload');

    update({ dirty: false });
    expect(unload().defaultPrevented).toBe(false);

    update({ dirty: true });
    unmount();
    expect(unload().defaultPrevented).toBe(false);
  });

  it('sets the return value the browser reads', () => {
    const added = vi.spyOn(window, 'addEventListener');
    renderGuard({ beforeUnloadMessage: 'Still editing' });
    const handler = added.mock.calls.find(([type]) => type === 'beforeunload')?.[1] as (event: unknown) => void;
    // jsdom's `Event.returnValue` is the legacy boolean, so the string is observed on a plain object.
    const event = { preventDefault: vi.fn(), returnValue: '' };

    handler(event);

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.returnValue).toBe('Still editing');
  });

  it('leaves the browser back button alone', () => {
    const added = vi.spyOn(window, 'addEventListener');
    renderGuard();

    expect(added.mock.calls.map(([type]) => type)).not.toContain('popstate');
  });
});
