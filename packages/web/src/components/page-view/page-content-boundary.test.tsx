import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as m from '@paraglide/messages.js';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { MarkdownTableFullscreen } from './markdown-table-fullscreen';
import {
  CONTENT_BOUNDARY_CLASS,
  PageContentBoundary,
  PageContentOverlayProvider,
  useClosePageContentOverlays,
  usePageContentOverlay,
} from './page-content-boundary';
import { RendererPresentation } from './renderer-presentation';

afterEach(() => {
  cleanup();
});

const expandTableLabel = m['page.table_fullscreen_open']();
const zoomLabel = m['page.diagram_zoom']();

/** A body with one enlargeable table and one enlargeable diagram, the way PageContent renders them. */
function Body() {
  return (
    <PageContentBoundary kind="document" className="crowi-prose">
      <MarkdownTableFullscreen>
        <tbody>
          <tr>
            <td>cell</td>
          </tr>
        </tbody>
      </MarkdownTableFullscreen>
      <RendererPresentation className="diagram-embed">
        <img alt="diagram" src="data:image/png;base64,iVBORw0KGgo=" />
      </RendererPresentation>
    </PageContentBoundary>
  );
}

type Opener = 'dialog' | 'sheet' | 'alert';

/** An application control that opens one of the shared primitives. */
function ApplicationControl({ kind }: { kind: Opener }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open {kind}
      </button>
      {kind === 'dialog' && (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>app dialog</DialogTitle>
            <input aria-label="app field" />
          </DialogContent>
        </Dialog>
      )}
      {kind === 'sheet' && (
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent aria-describedby={undefined}>
            <SheetTitle>app sheet</SheetTitle>
            <input aria-label="app field" />
          </SheetContent>
        </Sheet>
      )}
      {kind === 'alert' && (
        <AlertDialog open={open} onOpenChange={setOpen}>
          <AlertDialogContent aria-describedby={undefined}>
            <AlertDialogTitle>app confirmation</AlertDialogTitle>
            <input aria-label="app field" />
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}

describe('PageContentBoundary (B-1)', () => {
  it.each(['document', 'preview', 'expanded'] as const)('the %s kind always carries the fixed boundary class, whatever className is passed', (kind) => {
    const { container } = render(
      <PageContentBoundary kind={kind} className="crowi-prose custom">
        body
      </PageContentBoundary>,
    );
    const box = container.firstElementChild as HTMLElement;
    expect(box.getAttribute('data-crowi-content-boundary')).toBe(kind);
    expect(box.className.split(' ')).toEqual([CONTENT_BOUNDARY_CLASS, 'crowi-prose', 'custom']);
  });

  it('the boundary CSS isolates, contains paint and stays below application layers', () => {
    const css = readFileSync(path.resolve(__dirname, '../../app/globals.css'), 'utf8');
    const block = /\.crowi-content-boundary \{([^}]*)\}/.exec(css)?.[1] ?? '';
    for (const decl of [
      'position: relative',
      'isolation: isolate',
      'contain: layout paint',
      'z-index: 0',
      'min-width: 0',
      'max-width: 100%',
      'display: flow-root',
    ]) {
      expect(block).toContain(decl);
    }
    const math = /\.crowi-content-boundary \.katex-display \{([^}]*)\}/.exec(css)?.[1] ?? '';
    for (const decl of ['isolation: isolate', 'contain: paint', 'overflow-x: auto', 'display: block']) expect(math).toContain(decl);
  });
});

describe('content overlays close when an application layer opens (B-3 / B-4)', () => {
  it.each(['dialog', 'sheet', 'alert'] as const)('opening an application %s closes an open table fullscreen and leaves no focus trap behind', async (kind) => {
    render(
      <PageContentOverlayProvider>
        <Body />
        <ApplicationControl kind={kind} />
      </PageContentOverlayProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: expandTableLabel }));
    const contentDialog = screen.getByRole('dialog');
    expect(contentDialog.querySelector('[data-crowi-content-boundary="expanded"] td')?.textContent).toBe('cell');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: `open ${kind}`, hidden: true }));
    });

    expect(screen.queryByText('cell', { selector: '[role="dialog"] td' })).toBeNull();
    const field = await screen.findByLabelText('app field');
    // Dialog and sheet move focus into their first field; the alert dialog
    // focuses only its cancel action (none here). Either way focus is no
    // longer held by the closed body dialog.
    if (kind !== 'alert') expect(document.activeElement).toBe(field);
    expect(document.activeElement?.closest('[data-crowi-content-boundary]') ?? null).toBeNull();
    // The table is back inline, inside the document boundary.
    expect(screen.getByText('cell').closest('[data-crowi-content-boundary="document"]')).not.toBeNull();
  });

  it('opening an application dialog closes an open diagram lightbox', async () => {
    render(
      <PageContentOverlayProvider>
        <Body />
        <ApplicationControl kind="dialog" />
      </PageContentOverlayProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: zoomLabel }));
    expect(screen.getAllByRole('img', { name: 'diagram', hidden: true })).toHaveLength(2);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open dialog', hidden: true }));
    });
    expect(screen.getAllByRole('img', { name: 'diagram', hidden: true })).toHaveLength(1);
    expect(await screen.findByText('app dialog')).toBeTruthy();
  });

  it('content dialogs sit on the content layer, application dialogs on the application layer, and the close strip is outside the expanded boundary', () => {
    render(
      <PageContentOverlayProvider>
        <Body />
      </PageContentOverlayProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: expandTableLabel }));
    const content = screen.getByRole('dialog');
    expect(content.className).toContain('z-[45]');
    expect(content.className).not.toMatch(/(^|\s)z-50(\s|$)/);
    const close = screen.getByRole('button', { name: m['common.close']() });
    expect(close.closest('[data-crowi-content-boundary]')).toBeNull();
    const overlay = document.querySelector('[data-slot="dialog-overlay"]') as HTMLElement;
    expect(overlay.className).toContain('z-[44]');
  });

  it('a user close of a content dialog keeps the normal focus return; an application close prevents it', () => {
    const closes: Array<() => void> = [];
    const events: Event[] = [];
    function Probe() {
      const [open, setOpen] = useState(true);
      const { onCloseAutoFocus } = usePageContentOverlay(open, () => setOpen(false));
      closes.push(() => setOpen(false));
      return (
        <button
          type="button"
          onClick={() => {
            const event = new Event('focus-return', { cancelable: true });
            onCloseAutoFocus(event);
            events.push(event);
          }}
        >
          {open ? 'open' : 'closed'}
        </button>
      );
    }
    function AppCloser() {
      const close = useClosePageContentOverlays();
      return (
        <button type="button" onClick={() => close('application-open')}>
          app
        </button>
      );
    }
    render(
      <PageContentOverlayProvider>
        <Probe />
        <AppCloser />
      </PageContentOverlayProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'app' }));
    expect(screen.getByRole('button', { name: 'closed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'closed' }));
    expect(events[0].defaultPrevented).toBe(true);
    // The flag is consumed: the next (user) close return is left alone.
    fireEvent.click(screen.getByRole('button', { name: 'closed' }));
    expect(events[1].defaultPrevented).toBe(false);
  });

  it('a closed dialog is unregistered, and an unmounted one never receives a late close', () => {
    const close = vi.fn();
    function Overlay({ open }: { open: boolean }) {
      usePageContentOverlay(open, close);
      return null;
    }
    function AppCloser() {
      const closeAll = useClosePageContentOverlays();
      return (
        <button type="button" onClick={() => closeAll()}>
          app
        </button>
      );
    }
    const { rerender } = render(
      <PageContentOverlayProvider>
        <Overlay open />
        <AppCloser />
      </PageContentOverlayProvider>,
    );
    rerender(
      <PageContentOverlayProvider>
        <Overlay open={false} />
        <AppCloser />
      </PageContentOverlayProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'app' }));
    expect(close).not.toHaveBeenCalled();

    rerender(
      <PageContentOverlayProvider>
        <AppCloser />
      </PageContentOverlayProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'app' }));
    expect(close).not.toHaveBeenCalled();
  });

  it('nested boundaries (document → expanded) share the one registry', async () => {
    render(
      <PageContentOverlayProvider>
        <PageContentBoundary kind="document">
          <MarkdownTableFullscreen>
            <tbody>
              <tr>
                <td>
                  <RendererPresentation className="diagram-embed">
                    <img alt="nested diagram" src="data:image/png;base64,iVBORw0KGgo=" />
                  </RendererPresentation>
                </td>
              </tr>
            </tbody>
          </MarkdownTableFullscreen>
        </PageContentBoundary>
        <ApplicationControl kind="alert" />
      </PageContentOverlayProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: expandTableLabel }));
    fireEvent.click(screen.getByRole('button', { name: zoomLabel }));
    expect(screen.getAllByRole('dialog', { hidden: true }).length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open alert', hidden: true }));
    });
    expect(screen.queryAllByRole('dialog', { hidden: true })).toHaveLength(0);
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  it('without a provider (public / admin screens) the application primitives open normally and the close hook is a no-op', async () => {
    render(<ApplicationControl kind="dialog" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open dialog' }));
    });
    expect(await screen.findByText('app dialog')).toBeTruthy();
  });

  it('the provider is mounted once, in the authenticated shell', () => {
    const root = path.resolve(__dirname, '../..');
    const mounts: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) && readFileSync(full, 'utf8').includes('<PageContentOverlayProvider')) {
          mounts.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(mounts).toEqual([path.join('app', '(auth)', 'layout.tsx')]);
  });
});
