import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';

const { router, searchParams } = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
  searchParams: { current: new URLSearchParams('q=foo') },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  // The same instance until a navigation lands, which these tests never let happen.
  useSearchParams: () => searchParams.current,
}));
vi.mock('@/lib/use-search', () => ({
  SearchDisabledError: class extends Error {},
  useSearchPages: () => ({ data: undefined, isLoading: false, isFetching: false, error: null }),
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));

import SearchPage from './page';

const type = (value: string) => fireEvent.change(screen.getByRole('searchbox', { name: m['search.input.placeholder']() }), { target: { value } });
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  router.replace.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('SearchPage commit on Enter', () => {
  it('writes a preview URL after the debounce while typing', () => {
    render(<SearchPage />);
    type('bar');
    advance(300);
    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledWith('/_search?q=bar&preview=1');
  });

  it('keeps the committed URL when Enter comes before the debounce fires', () => {
    render(<SearchPage />);
    type('bar');
    advance(100);
    fireEvent.submit(screen.getByRole('search'));
    advance(1000);
    expect(router.replace.mock.calls).toEqual([['/_search?q=bar']]);
  });
});
