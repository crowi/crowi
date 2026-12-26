import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api-client', () => ({ apiClient: { pages: {} } }));

import * as m from '@paraglide/messages.js';
import { LikeButton } from './like-button';

const renderButton = (props: Partial<Parameters<typeof LikeButton>[0]> = {}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <LikeButton pageId="p1" isLiked={false} {...props} />
    </QueryClientProvider>,
  );

describe('LikeButton', () => {
  it('keeps its text label without a count', () => {
    renderButton();

    expect(screen.getByRole('button', { name: m['page.like_aria_add']() })).toHaveTextContent(m['page.like_label']());
  });

  it('shows the number of likes and says what pressing does when given a count', () => {
    renderButton({ count: 3, isLiked: true });

    const button = screen.getByRole('button', { name: m['feeds.reader.like_aria']({ count: 3, action: m['page.like_aria_remove']() }) });
    expect(button).toHaveTextContent(/^3$/);
    expect(button).toHaveAttribute('aria-pressed', 'true');
  });
});
