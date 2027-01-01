import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './select';

describe('Select', () => {
  it.each(['Enter', ' '])('keeps the key that chooses an option (%j) from also pressing what the choice opens', async (key) => {
    Element.prototype.scrollIntoView ??= vi.fn();
    Element.prototype.hasPointerCapture ??= vi.fn(() => false);
    const onValueChange = vi.fn();
    render(
      <Select value="a" onValueChange={onValueChange} defaultOpen>
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="a">first</SelectItem>
          <SelectItem value="b">second</SelectItem>
        </SelectContent>
      </Select>,
    );
    // fireEvent answers false when the browser's own action, a click on whatever has the focus by then, was prevented.
    expect(fireEvent.keyDown(await screen.findByRole('option', { name: 'second' }), { key })).toBe(false);
    expect(onValueChange).toHaveBeenCalledWith('b');
  });
});
