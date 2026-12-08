import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, Suspense, Component, type ReactNode } from 'react';
import { render, cleanup, screen } from '@testing-library/react';

/**
 * feature-restricted-grant-share-banner Phase 1 — revival of the legacy
 * `/_r/<id>` alias route.
 *
 * Renaming the on-disk directory from the literal `_r` to `%5Fr` (the
 * URL-encoded `_`, matching sibling private-folder-avoiding routes like
 * `%5Fedit`) is what actually makes `/_r/<id>` route here instead of
 * falling through to the catch-all as a private-folder 404 — see the
 * spec's "背景" for why the literal-underscore directory was silently dead
 * since it landed. `[id]/page.tsx` itself is byte-for-byte unchanged by
 * the rename; these are route-level tests for that unchanged component,
 * newly meaningful now that the route actually resolves.
 */

const { notFound } = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    // Mirrors the real `next/navigation` `notFound()` contract (return
    // type `never` — it always throws) so the component's control flow
    // after the `if (!isObjectId(id))` guard is exercised the same way it
    // would be in production: nothing after the guard runs once id is
    // invalid.
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/navigation', () => ({ notFound, useSearchParams: () => new URLSearchParams('access=the-key') }));

vi.mock('@/components/id-redirector', () => ({
  IdRedirector: ({ pageId, accessKey }: { pageId: string; accessKey: string | null }) => (
    <div data-testid="id-redirector" data-access={accessKey}>
      {pageId}
    </div>
  ),
}));

import IdRedirectAliasPage from './page';

/** Catches the `notFound()` throw so the invalid-id test can observe it. */
class NotFoundBoundary extends Component<{ children: ReactNode }, { caught: boolean }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { caught: false };
  }
  static getDerivedStateFromError() {
    return { caught: true };
  }
  render() {
    return this.state.caught ? null : this.props.children;
  }
}

const VALID_ID = '507f1f77bcf86cd799439011';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('(auth)/%5Fr/[id]/page — legacy /_r/<id> alias route revival', () => {
  it('mounts IdRedirector for a valid ObjectId segment', async () => {
    // `use(params)` suspends on the first render pass even for an
    // already-resolved promise (React only learns the value once its own
    // internal `.then()` tracking fires, which needs at least one
    // microtask tick) — `await act(async () => render(...))` lets that
    // resolution + the resulting re-render flush before we assert.
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <IdRedirectAliasPage params={Promise.resolve({ id: VALID_ID })} />
        </Suspense>,
      );
    });

    expect(screen.getByTestId('id-redirector')).toHaveTextContent(VALID_ID);
    expect(notFound).not.toHaveBeenCalled();
  });

  it('passes access to IdRedirector', async () => {
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <IdRedirectAliasPage params={Promise.resolve({ id: VALID_ID })} />
        </Suspense>,
      );
    });

    expect(screen.getByTestId('id-redirector')).toHaveAttribute('data-access', 'the-key');
  });

  it('calls notFound() for a non-ObjectId id segment, never mounting IdRedirector', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await act(async () => {
      render(
        <NotFoundBoundary>
          <Suspense fallback={null}>
            <IdRedirectAliasPage params={Promise.resolve({ id: 'not-an-object-id' })} />
          </Suspense>
        </NotFoundBoundary>,
      );
    });

    expect(notFound).toHaveBeenCalledWith();
    expect(screen.queryByTestId('id-redirector')).not.toBeInTheDocument();

    consoleSpy.mockRestore();
  });
});
