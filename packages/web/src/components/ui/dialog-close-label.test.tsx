import * as m from '@paraglide/messages.js';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog, DialogContent, DialogTitle } from './dialog';
import { Sheet, SheetContent, SheetTitle } from './sheet';

describe('the close button of a dialog and of a sheet', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is named in the language of the screen', async () => {
    const { overwriteGetLocale, getLocale } = await import('@paraglide/runtime.js');
    const original = getLocale;
    overwriteGetLocale(() => 'ja');
    try {
      const dialog = render(
        <Dialog open>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>title</DialogTitle>
          </DialogContent>
        </Dialog>,
      );
      expect(screen.getByRole('button').textContent).toBe(m['common.close']({}, { locale: 'ja' }));
      dialog.unmount();
      render(
        <Sheet open>
          <SheetContent aria-describedby={undefined}>
            <SheetTitle>title</SheetTitle>
          </SheetContent>
        </Sheet>,
      );
      expect(screen.getByRole('button').textContent).toBe(m['common.close']({}, { locale: 'ja' }));
    } finally {
      overwriteGetLocale(original);
    }
  });
});
