import * as m from '@paraglide/messages.js';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SlackChannelPicker } from './slack-channel-picker';

const named = (...names: string[]) => names.map((name, i) => ({ id: `C${i}`, name, isMember: true }));
const channels = named('dev', 'dev-daily', 'general', 'random');

function renderPicker(props: Partial<Parameters<typeof SlackChannelPicker>[0]> = {}) {
  const onChange = vi.fn();
  render(<SlackChannelPicker channels={channels} value={null} onChange={onChange} {...props} />);
  return { onChange, input: screen.getByRole('combobox') };
}
const options = () => screen.queryAllByRole('option').map((option) => option.textContent);

describe('SlackChannelPicker', () => {
  it('narrows by part of the name, ignoring case and a leading #', () => {
    const { input } = renderPicker();
    fireEvent.focus(input);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(options()).toEqual(['#dev', '#dev-daily', '#general', '#random']);

    fireEvent.change(input, { target: { value: '#DEV' } });
    expect(options()).toEqual(['#dev', '#dev-daily']);

    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(options()).toEqual([]);
    expect(screen.getByText(m['feeds.notify.channel_none']())).toBeInTheDocument();
  });

  it('gives a chosen entry as the value, never the typed text', () => {
    const { input, onChange } = renderPicker();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'gen' } });
    fireEvent.click(screen.getByRole('option', { name: '#general' }));
    expect(onChange).toHaveBeenCalledWith({ id: 'C2', name: 'general' });

    fireEvent.change(input, { target: { value: 'free text' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue('');
  });

  it('moves with the arrows, takes with Enter and closes with Escape', () => {
    const { input, onChange } = renderPicker({ value: { id: 'C1', name: 'dev-daily' } });
    expect(input).toHaveValue('#dev-daily');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: '#dev-daily' }).id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ id: 'C0', name: 'dev' });
    expect(input).toHaveAttribute('aria-expanded', 'false');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(input).not.toHaveAttribute('aria-activedescendant');
  });

  it('draws fifty of thousands and asks to narrow them', () => {
    const { input } = renderPicker({ channels: named(...Array.from({ length: 2000 }, (_, i) => `team-${i}`)) });
    fireEvent.focus(input);

    expect(options()).toHaveLength(50);
    expect(screen.getByText(m['feeds.notify.channel_narrow']())).toBeInTheDocument();
  });

  it('cannot be operated while disabled, and still shows the stored name', () => {
    const { input } = renderPicker({ channels: [], value: { id: 'C9', name: 'kept' }, disabled: true });

    expect(input).toBeDisabled();
    expect(input).toHaveValue('#kept');
  });
});
