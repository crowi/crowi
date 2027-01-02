import * as m from '@paraglide/messages.js';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SlackChannelPicker } from './slack-channel-picker';

const named = (...names: string[]) => names.map((name, i) => ({ id: `C${i}`, name, isMember: true, isPrivate: false }));
const channels = named('dev', 'dev-daily', 'general', 'random');

function renderPicker(props: Partial<Parameters<typeof SlackChannelPicker>[0]> = {}) {
  const onChange = vi.fn();
  render(<SlackChannelPicker channels={channels} privateChannels="included" value={null} onChange={onChange} {...props} />);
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
    expect(onChange).toHaveBeenCalledWith({ id: 'C2', name: 'general', isPrivate: false });

    fireEvent.change(input, { target: { value: 'free text' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue('');
  });

  it('moves with the arrows, takes with Enter and closes with Escape', () => {
    const { input, onChange } = renderPicker({ value: { id: 'C1', name: 'dev-daily', isPrivate: false } });
    expect(input).toHaveValue('#dev-daily');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: '#dev-daily' }).id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ id: 'C0', name: 'dev', isPrivate: false });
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
    const { input } = renderPicker({ channels: [], value: { id: 'C9', name: 'kept', isPrivate: false }, disabled: true });

    expect(input).toBeDisabled();
    expect(input).toHaveValue('#kept');
  });

  const badge = () => m['feeds.notify.channel_private_badge']();
  const leads = { id: 'G1', name: 'leads', isMember: true, isPrivate: true };

  it('marks private channels, and gives them back as private', () => {
    const { input, onChange } = renderPicker({ channels: [...channels, leads] });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'leads' } });

    fireEvent.click(screen.getByRole('option', { name: `#leads${badge()}` }));
    expect(onChange).toHaveBeenCalledWith({ id: 'G1', name: 'leads', isPrivate: true });
  });

  it('shows a channel whose name is hidden as a private channel', () => {
    const { input } = renderPicker({ value: { id: null, name: null, isPrivate: true }, disabled: true });

    expect(input).toHaveValue(m['feeds.notify.channel_private_hidden']());
  });

  it('picks among many private channels with long names from the keyboard alone', () => {
    const long = 'x'.repeat(80);
    const many = Array.from({ length: 60 }, (_, i) => ({ ...leads, id: `G${i}`, name: `${long}${i}` }));
    const { input, onChange } = renderPicker({ channels: many });

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options()).toHaveLength(50);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ id: 'G1', name: `${long}1`, isPrivate: true });
  });

  it.each([
    ['app-update-needed', () => m['feeds.notify.channel_private_reason.app_update_needed']()],
    ['no-email', () => m['feeds.notify.channel_private_reason.no_email']()],
    ['no-slack-user', () => m['feeds.notify.channel_private_reason.no_slack_user']()],
    ['unavailable', () => m['feeds.notify.channel_private_reason.unavailable']()],
  ] as const)('says why private channels are missing under "nothing found" (%s)', (privateChannels, text) => {
    const { input } = renderPicker({ privateChannels });
    fireEvent.focus(input);
    expect(screen.queryByText(text())).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(screen.getByText(text())).toBeInTheDocument();
  });

  it.each(['included', null] as const)('gives no reason when private channels are %s', (privateChannels) => {
    const { input } = renderPicker({ privateChannels });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'zzz' } });

    expect(screen.getByText(m['feeds.notify.channel_none']())).toHaveTextContent(new RegExp(`^${m['feeds.notify.channel_none']()}$`));
  });
});
