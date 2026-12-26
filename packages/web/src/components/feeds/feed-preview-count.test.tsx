import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import * as m from '@paraglide/messages.js';
import { FeedPreviewCount } from './feed-preview-count';

describe('FeedPreviewCount', () => {
  it('counts the pages beyond the rows shown', () => {
    const { container } = render(<FeedPreviewCount count={{ value: 12, capped: false }} shown={4} />);

    expect(container).toHaveTextContent(m['feeds.builder.preview_more_count']({ count: 8 }));
  });

  it('says at least when the count stopped early', () => {
    const { container } = render(<FeedPreviewCount count={{ value: 100, capped: true }} shown={4} />);

    expect(container).toHaveTextContent(m['feeds.builder.preview_more_count_at_least']({ count: 96 }));
  });

  it.each([
    ['there is no count', undefined],
    ['every page is shown', { value: 4, capped: false }],
    ['an early stop counted no more than shown', { value: 3, capped: true }],
  ])('says nothing when %s', (_label, count) => {
    const { container } = render(<FeedPreviewCount count={count} shown={4} />);

    expect(container).toBeEmptyDOMElement();
  });
});
