import { m } from '@paraglide/messages.js';
import { fireEvent, render, screen, within } from '@testing-library/react';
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

    expect(labels()).toEqual((['add_author', 'add_last_updater', 'add_depth', 'add_created', 'add_type'] as const).map((key) => m[`feeds.builder.${key}`]()));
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
});
