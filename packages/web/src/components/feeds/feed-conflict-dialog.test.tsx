import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import * as m from '@paraglide/messages.js';
import { FeedConflictDialog } from './feed-conflict-dialog';

const renderDialog = () => {
  const handlers = { onKeepEditing: vi.fn(), onLoad: vi.fn(), onOverwrite: vi.fn() };
  render(<FeedConflictDialog open {...handlers} />);
  return handlers;
};
const button = (key: 'keep_editing' | 'load' | 'overwrite') => screen.getByRole('button', { name: m[`feeds.sync.${key}`]() });

describe('FeedConflictDialog', () => {
  it('says what each choice loses, and starts on keep editing', () => {
    renderDialog();

    const dialog = screen.getByRole('alertdialog', { name: m['feeds.sync.conflict_title']() });
    expect(dialog).toHaveAccessibleDescription(m['feeds.sync.conflict_body']());
    expect(button('keep_editing')).toHaveFocus();
  });

  it.each([
    ['keep_editing', 'onKeepEditing'],
    ['load', 'onLoad'],
    ['overwrite', 'onOverwrite'],
  ] as const)('reports %s and nothing else', (key, expected) => {
    const handlers = renderDialog();

    fireEvent.click(button(key));

    for (const [name, handler] of Object.entries(handlers)) expect(handler).toHaveBeenCalledTimes(name === expected ? 1 : 0);
  });

  it('keeps editing on Escape', () => {
    const { onKeepEditing, onOverwrite } = renderDialog();

    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });

    expect(onKeepEditing).toHaveBeenCalled();
    expect(onOverwrite).not.toHaveBeenCalled();
  });
});
