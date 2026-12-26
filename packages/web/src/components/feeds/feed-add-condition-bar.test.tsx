import * as m from '@paraglide/messages.js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeFeedSchemaResponse } from '@/lib/test-utils/feed-factories';
import { FeedAddConditionBar, type FeedAddConditionBarProps } from './feed-add-condition-bar';

const onAdd = vi.fn();
const LABEL = 'Add';

const renderBar = (props: Partial<FeedAddConditionBarProps> = {}) =>
  render(
    <FeedAddConditionBar
      label={LABEL}
      conditions={makeFeedSchemaResponse().conditions}
      present={[]}
      limitReached={false}
      maxConditions={16}
      keyword={{}}
      onAdd={onAdd}
      {...props}
    />,
  );

const labels = () =>
  within(screen.getByRole('group', { name: LABEL }))
    .queryAllByRole('button')
    .map((button) => button.textContent);

describe('FeedAddConditionBar', () => {
  it('leaves out what cannot be evaluated, what is already there and the keyword where it does not belong', () => {
    renderBar({ present: ['path', 'updatedAt'], keyword: undefined });

    expect(labels()).toEqual((['add_author', 'add_last_updater', 'add_created', 'add_depth', 'add_type'] as const).map((key) => m[`feeds.builder.${key}`]()));
  });

  it('adds the pressed kind', () => {
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: m['feeds.builder.add_updated_within']() }));

    expect(onAdd).toHaveBeenCalledWith('updatedWithin');
  });

  it('disables every button at the limit and says why', () => {
    renderBar({ limitReached: true, maxConditions: 3 });

    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    expect(screen.getByText(m['feeds.builder.condition_too_many']({ max: 3 }))).toBeInTheDocument();
  });

  it('says so when nothing is left to add', () => {
    renderBar({ present: ['path', 'author', 'lastUpdater', 'updatedAt', 'depth', 'createdAt', 'type', 'text'] });

    expect(labels()).toEqual([]);
    expect(screen.getByText(m['feeds.builder.add_none']())).toBeInTheDocument();
  });

  it('keeps an unusable keyword disabled with its reason', () => {
    renderBar({ keyword: { disabledReason: 'no search' } });
    const button = screen.getByRole('button', { name: m['feeds.builder.add_keyword']() });

    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription('no search');
  });

  const openMenu = () => fireEvent.keyDown(screen.getByRole('button', { name: LABEL }), { key: 'Enter' });

  it('offers the kinds from one button in the menu form, chosen from the keyboard', async () => {
    renderBar({ variant: 'menu', keyword: undefined, present: ['path'] });
    expect(labels()).toEqual([LABEL]);

    openMenu();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(
      (['add_author', 'add_last_updater', 'add_updated_within', 'add_created', 'add_depth', 'add_updated', 'add_type'] as const).map((key) =>
        m[`feeds.builder.${key}`](),
      ),
    );
    await act(async () => fireEvent.keyDown(screen.getByRole('menuitem', { name: m['feeds.builder.add_depth']() }), { key: 'Enter' }));

    await waitFor(() => expect(onAdd).toHaveBeenCalledWith('depth'));
  });

  it.each([
    ['at the limit', { limitReached: true, maxConditions: 3 }, () => m['feeds.builder.condition_too_many']({ max: 3 })],
    [
      'with nothing left',
      { present: ['path', 'author', 'lastUpdater', 'updatedAt', 'depth', 'createdAt', 'type', 'text'] },
      () => m['feeds.builder.add_none'](),
    ],
  ])('disables the menu button %s and says why', (_label, props, note) => {
    renderBar({ variant: 'menu', keyword: undefined, ...props });

    expect(screen.getByRole('button', { name: LABEL })).toBeDisabled();
    expect(screen.getByText(note())).toBeInTheDocument();
  });
});
