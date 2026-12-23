import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FeedLoadMore, type FeedLoadMoreProps } from './feed-load-more';

const props = (overrides: Partial<FeedLoadMoreProps> = {}): FeedLoadMoreProps => ({
  hasNextPage: true,
  isLoading: false,
  onLoadMore: vi.fn(),
  count: 2,
  endMessage: 'end',
  loadedMessage: (count) => `showing ${count}`,
  ...overrides,
});

const button = () => screen.queryByRole('button');

describe('FeedLoadMore', () => {
  it('offers the next page while there is a cursor, however short the page was', () => {
    const onLoadMore = vi.fn();
    const { rerender } = render(<FeedLoadMore {...props({ onLoadMore, count: 0 })} />);
    fireEvent.click(button() as HTMLElement);
    expect(onLoadMore).toHaveBeenCalledOnce();

    rerender(<FeedLoadMore {...props({ isLoading: true })} />);
    rerender(<FeedLoadMore {...props({ count: 1 })} />);
    expect(button()).toHaveFocus();
    expect(screen.queryByText('end')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('moves focus to the end marker and announces the count when the last page removes the button', () => {
    const { rerender } = render(<FeedLoadMore {...props()} />);
    fireEvent.click(button() as HTMLElement);
    rerender(<FeedLoadMore {...props({ hasNextPage: false, count: 7 })} />);

    expect(button()).not.toBeInTheDocument();
    expect(screen.getByText('end')).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('showing 7');
  });

  it('leaves the focus alone when the reader moved on while the last page was loading', () => {
    const view = (overrides: Partial<FeedLoadMoreProps>) => (
      <>
        <input aria-label="name" />
        <FeedLoadMore {...props(overrides)} />
      </>
    );
    const { rerender } = render(view({}));
    fireEvent.click(button() as HTMLElement);
    screen.getByRole('textbox').focus();
    rerender(view({ hasNextPage: false }));

    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('neither steals focus nor announces for a list that was complete from the start', () => {
    render(<FeedLoadMore {...props({ hasNextPage: false })} />);
    expect(screen.queryByText('end')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(document.body).toHaveFocus();
  });

  it('leaves the announcement to the caller when asked', () => {
    render(<FeedLoadMore {...props({ announce: false })} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
