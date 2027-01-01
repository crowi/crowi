import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from './alert-dialog';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './dropdown-menu';

const closeWithEscape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

/** Radix hands the focus back one task after the dialog is gone. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

function Controlled({ onClose, field = false, openerStays = true }: { onClose?: () => void; field?: boolean; openerStays?: boolean }) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  return (
    <>
      <input aria-label="elsewhere" />
      {(openerStays || !opened) && (
        <button
          type="button"
          onClick={() => {
            setOpen(true);
            setOpened(true);
          }}
        >
          open
        </button>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) onClose?.();
        }}
      >
        <DialogContent>
          <DialogTitle>title</DialogTitle>
          <DialogDescription>description</DialogDescription>
          {field && <input aria-label="field" autoFocus />}
        </DialogContent>
      </Dialog>
    </>
  );
}

async function openFromButton() {
  const opener = screen.getByRole('button', { name: 'open' });
  opener.focus();
  fireEvent.click(opener);
  await screen.findByRole('dialog');
  return opener;
}

async function closeDialog() {
  closeWithEscape();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await settle();
}

describe('focus after a dialog that has no trigger of its own closes', () => {
  it('goes back to the button that opened it', async () => {
    render(<Controlled />);
    const opener = await openFromButton();
    await closeDialog();
    expect(document.activeElement).toBe(opener);
  });

  it('goes back to the button when a field of the dialog takes the focus as it mounts', async () => {
    render(<Controlled field />);
    const opener = await openFromButton();
    expect(document.activeElement).toBe(screen.getByLabelText('field'));
    await closeDialog();
    expect(document.activeElement).toBe(opener);
  });

  it('goes back to the button pressed in a browser that does not focus a button on press', async () => {
    render(<Controlled />);
    screen.getByLabelText('elsewhere').focus();
    const opener = screen.getByRole('button', { name: 'open' });
    fireEvent.pointerDown(opener);
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(opener);
    await screen.findByRole('dialog');
    await closeDialog();
    expect(document.activeElement).toBe(opener);
  });

  it('goes back to the button of the menu it was chosen from', async () => {
    function FromMenu() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger>menu</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => setOpen(true)}>delete</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <AlertDialog open={open} onOpenChange={setOpen}>
            <AlertDialogContent>
              <AlertDialogTitle>title</AlertDialogTitle>
              <AlertDialogDescription>description</AlertDialogDescription>
              <button type="button">ok</button>
            </AlertDialogContent>
          </AlertDialog>
        </>
      );
    }
    render(<FromMenu />);
    const trigger = screen.getByRole('button', { name: 'menu' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const item = await screen.findByRole('menuitem', { name: 'delete' });
    item.focus();
    fireEvent.keyDown(item, { key: 'Enter' });
    await screen.findByRole('alertdialog');
    await settle();
    closeWithEscape();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await settle();
    expect(document.activeElement).toBe(trigger);
  });

  it('goes back to the select when one of its options opened the dialog', async () => {
    render(
      <>
        <div role="listbox" aria-label="options" tabIndex={-1}>
          <button type="button" role="option" aria-selected={false}>
            choice
          </button>
        </div>
        <Controlled />
      </>,
    );
    const opener = screen.getByRole('button', { name: 'open' });
    opener.focus();
    screen.getByRole('option', { name: 'choice' }).focus();
    fireEvent.click(opener);
    await screen.findByRole('dialog');
    await closeDialog();
    expect(document.activeElement).toBe(opener);
  });

  it('goes back to the button inside a dialog that lost the focus to the dialog itself while it was disabled', async () => {
    function Outer() {
      const [confirming, setConfirming] = useState(false);
      return (
        <Dialog open>
          <DialogContent>
            <DialogTitle>outer</DialogTitle>
            <DialogDescription>description</DialogDescription>
            <button type="button" onClick={() => setConfirming(true)}>
              save
            </button>
            <AlertDialog open={confirming} onOpenChange={setConfirming}>
              <AlertDialogContent>
                <AlertDialogTitle>confirm</AlertDialogTitle>
                <AlertDialogDescription>description</AlertDialogDescription>
                <button type="button">ok</button>
              </AlertDialogContent>
            </AlertDialog>
          </DialogContent>
        </Dialog>
      );
    }
    render(<Outer />);
    const save = await screen.findByRole('button', { name: 'save' });
    save.focus();
    screen.getByRole('dialog').focus();
    fireEvent.click(save);
    await screen.findByRole('alertdialog');
    closeWithEscape();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await settle();
    expect(document.activeElement).toBe(save);
  });

  it('does not go to an area that only scripts can focus', async () => {
    render(
      <main tabIndex={-1}>
        <p>text</p>
        <Controlled />
      </main>,
    );
    fireEvent.pointerDown(screen.getByText('text'));
    fireEvent.click(screen.getByRole('button', { name: 'open' }));
    await screen.findByRole('dialog');
    await closeDialog();
    expect(document.activeElement).toBe(document.body);
  });

  it('stays where the screen put it while closing', async () => {
    render(<Controlled onClose={() => setTimeout(() => screen.getByLabelText('elsewhere').focus(), 0)} />);
    await openFromButton();
    await closeDialog();
    expect(document.activeElement).toBe(screen.getByLabelText('elsewhere'));
  });

  it('does not fail when the button is gone', async () => {
    render(<Controlled openerStays={false} />);
    await openFromButton();
    await closeDialog();
    expect(document.activeElement).toBe(document.body);
  });
});
