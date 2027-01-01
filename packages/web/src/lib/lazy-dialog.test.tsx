// @vitest-environment jsdom
import * as m from '@paraglide/messages.js';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lazyDialog } from './lazy-dialog';
import { notify } from './notify';

vi.mock('./notify', () => ({ notify: { error: vi.fn() } }));

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
}
const Real = ({ open, name }: Props) => <p>{`${name} ${open ? 'open' : 'closed'}`}</p>;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('lazyDialog', () => {
  it('fetches the dialog when it first opens, and keeps it mounted afterwards', async () => {
    const load = vi.fn(async () => Real);
    const Lazy = lazyDialog<Props>(load);
    const { rerender } = render(<Lazy open={false} onOpenChange={vi.fn()} name="move" />);
    expect(load).not.toHaveBeenCalled();

    rerender(<Lazy open onOpenChange={vi.fn()} name="move" />);
    expect(await screen.findByText('move open')).toBeTruthy();

    rerender(<Lazy open={false} onOpenChange={vi.fn()} name="move" />);
    expect(screen.getByText('move closed')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not fetch again what was fetched ahead, and says nothing when that failed', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('chunk')).mockResolvedValue(Real);
    const Lazy = lazyDialog<Props>(load);
    Lazy.preload();
    await Promise.resolve();
    Lazy.preload();
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    render(<Lazy open onOpenChange={vi.fn()} name="move" />);
    expect(await screen.findByText('move open')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
    expect(notify.error).not.toHaveBeenCalled();
  });

  it('closes and says so when the fetch fails, and tries again the next time', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('chunk')).mockResolvedValue(Real);
    const Lazy = lazyDialog<Props>(load);
    const onOpenChange = vi.fn();
    const { rerender } = render(<Lazy open onOpenChange={onOpenChange} name="move" />);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(notify.error).toHaveBeenCalledWith(m['common.dialog_load_failed']());

    rerender(<Lazy open={false} onOpenChange={onOpenChange} name="move" />);
    rerender(<Lazy open onOpenChange={onOpenChange} name="move" />);
    expect(await screen.findByText('move open')).toBeTruthy();
  });

  it('does not open a dialog that was closed while it loaded', async () => {
    let finish!: (component: typeof Real) => void;
    const Lazy = lazyDialog<Props>(() => new Promise((resolve) => (finish = resolve)));
    const { rerender } = render(<Lazy open onOpenChange={vi.fn()} name="move" />);
    rerender(<Lazy open={false} onOpenChange={vi.fn()} name="move" />);
    finish(Real);
    await Promise.resolve();
    expect(screen.queryByText('move open')).toBeNull();
  });
});
