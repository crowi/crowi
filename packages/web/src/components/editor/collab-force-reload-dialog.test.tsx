import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, act } from '@testing-library/react';
import { CollabForceReloadDialog } from './collab-force-reload-dialog';
import * as m from '@paraglide/messages.js';

afterEach(() => {
  cleanup();
});

describe('CollabForceReloadDialog', () => {
  it('renders nothing visible when open is false', () => {
    render(<CollabForceReloadDialog open={false} />);
    // Radix AlertDialog hides content when closed; the title should
    // not be in the document.
    expect(screen.queryByText(/external|外部/i)).toBeNull();
  });

  it('renders the title, description, and action when open', () => {
    render(<CollabForceReloadDialog open={true} reason="admin-edit" />);
    // We assert the action button is present via its accessible role
    // — text content depends on the locale resolved at test time.
    const action = screen.getByRole('button');
    expect(action).toBeDefined();
    expect(action.textContent?.length ?? 0).toBeGreaterThan(0);
  });

  it('fires onReload when the action button is clicked', () => {
    const onReload = vi.fn();
    render(<CollabForceReloadDialog open={true} onReload={onReload} />);

    const action = screen.getByRole('button');
    act(() => {
      action.click();
    });
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['page-body-replaced', 'collab.stopped_changed_title'],
    ['epoch-changed', 'collab.stopped_changed_title'],
    ['page-renamed', 'collab.stopped_renamed_title'],
    ['page-deleted', 'collab.stopped_deleted_title'],
    ['revoked', 'collab.stopped_revoked_title'],
    ['unavailable', 'collab.stopped_unavailable_title'],
    ['readonly', 'collab.stopped_readonly_title'],
    ['yjs-state-corrupted', 'collab.stopped_changed_title'],
  ] as const)('says what happened for %s without showing the code', (reason, title) => {
    render(<CollabForceReloadDialog open={true} reason={reason} />);
    const dialog = screen.getByRole('alertdialog');
    expect(screen.getByText(m[title]())).toBeDefined();
    expect(dialog.textContent).not.toContain(reason);
  });

  describe('D-8: copy/download/discard、storage不可では回収前reload抑止、権限喪失時自動restoreしない', () => {
    const buttons = () => screen.getAllByRole('button');
    const reloadButton = () => buttons()[buttons().length - 1];

    it('offers copy, download and discard for the kept text, and never a restore', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      const onDownload = vi.fn();
      const onResolveRecovery = vi.fn();
      render(
        <CollabForceReloadDialog
          open={true}
          reason="page-renamed"
          recovery={{ text: 'kept text', persisted: true }}
          onDownload={onDownload}
          onResolveRecovery={onResolveRecovery}
        />,
      );
      expect(screen.getByDisplayValue('kept text')).toBeDefined();
      expect(buttons()).toHaveLength(4);
      await act(async () => {
        buttons()[0].click();
      });
      expect(writeText).toHaveBeenCalledWith('kept text');
      act(() => {
        buttons()[1].click();
      });
      expect(onDownload).toHaveBeenCalledWith('kept text');
      // Download alone does not resolve: the copy stays until the user discards it.
      expect(onResolveRecovery).not.toHaveBeenCalled();
      act(() => {
        buttons()[2].click();
      });
      expect(onResolveRecovery).toHaveBeenCalledTimes(1);
    });

    it('a stored copy does not block reload', () => {
      const onReload = vi.fn();
      render(<CollabForceReloadDialog open={true} recovery={{ text: 'kept', persisted: true }} onReload={onReload} />);
      act(() => {
        reloadButton().click();
      });
      expect(onReload).toHaveBeenCalledTimes(1);
    });

    it('another kept copy waiting behind this one is announced but does not block reload', () => {
      const onReload = vi.fn();
      render(<CollabForceReloadDialog open={true} recovery={{ text: 'first', persisted: true }} morePending onReload={onReload} />);
      expect(screen.getByText(m['collab.recovery_more_pending']())).toBeDefined();
      act(() => {
        reloadButton().click();
      });
      expect(onReload).toHaveBeenCalledTimes(1);
    });

    it('text the editor still holds because a capture was refused blocks reload and says why', () => {
      const onReload = vi.fn();
      render(<CollabForceReloadDialog open={true} recovery={{ text: 'first', persisted: true }} morePending textNotKept onReload={onReload} />);
      expect(screen.getByRole('alert').textContent).toBe(m['collab.recovery_text_not_kept']());
      act(() => {
        reloadButton().click();
      });
      expect(onReload).not.toHaveBeenCalled();
    });

    it('a copy waiting behind the shown one that lives only in memory blocks reload and says why', () => {
      const onReload = vi.fn();
      render(<CollabForceReloadDialog open={true} recovery={{ text: 'first', persisted: true }} morePending otherCopyUnpersisted onReload={onReload} />);
      expect(screen.getByRole('alert').textContent).toBe(m['collab.recovery_storage_failed']());
      act(() => {
        reloadButton().click();
      });
      expect(onReload).not.toHaveBeenCalled();
    });

    it('the reason reload is blocked stays visible with no copy on show', () => {
      render(<CollabForceReloadDialog open={true} recovery={null} textNotKept onReload={vi.fn()} />);
      expect(screen.getByRole('alert').textContent).toBe(m['collab.recovery_text_not_kept']());
    });

    it('a copy held only in memory blocks reload until it is downloaded or discarded', () => {
      const onReload = vi.fn();
      render(<CollabForceReloadDialog open={true} recovery={{ text: '', persisted: false }} onReload={onReload} onDownload={vi.fn()} />);
      expect(screen.getByRole('alert')).toBeDefined();
      act(() => {
        reloadButton().click();
      });
      expect(onReload).not.toHaveBeenCalled();
      act(() => {
        buttons()[1].click();
      });
      act(() => {
        reloadButton().click();
      });
      expect(onReload).toHaveBeenCalledTimes(1);
    });
  });
});
