import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const { useSearchPages } = vi.hoisted(() => ({ useSearchPages: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams('q=foo') }));
vi.mock('@/lib/use-search', async () => ({ ...(await vi.importActual<typeof import('@/lib/use-search')>('@/lib/use-search')), useSearchPages }));
vi.mock('@/lib/use-recently-viewed', () => ({ useRecentlyViewedPages: () => ({ data: undefined, isLoading: false }) }));

import { GlobalSearchInput } from './global-search-input';

it('asks for suggestions only while the box has the focus, not for the term the results page already searched', async () => {
  useSearchPages.mockReturnValue({ data: undefined, isLoading: false, isError: false });
  render(<GlobalSearchInput />);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(useSearchPages.mock.calls.map(([params]) => params.q)).not.toContain('foo');

  fireEvent.focus(screen.getByRole('searchbox'));
  await waitFor(() => expect(useSearchPages).toHaveBeenLastCalledWith({ q: 'foo', preview: true }));
});
