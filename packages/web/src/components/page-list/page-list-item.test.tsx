import type { Page, PageListRow } from '@crowi/api-contract';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// `next/link` renders a plain anchor in unit tests (same minimal mock as
// `user-subpages.test.tsx`).
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { remove, revert, restorePreview } = vi.hoisted(() => ({ remove: vi.fn(), revert: vi.fn(), restorePreview: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { pages: { $delete: remove, revert: { $post: revert }, 'restore-preview': { $post: restorePreview } } },
}));

import * as m from '@paraglide/messages.js';
import { PageListItem } from './page-list-item';

function makePage(overrides: Partial<Page> = {}): Page {
  return {
    _id: 'page-1',
    path: '/docs/example',
    commentCount: 0,
    createdAt: new Date('2026-05-01T00:00:00.000Z').toISOString(),
    updatedAt: new Date('2026-05-01T00:00:00.000Z').toISOString(),
    likerCount: 0,
    seenUsersCount: 0,
    isLiked: false,
    ...overrides,
  } as Page;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PageListItem', () => {
  it('renders a list row whose revision has no body, crediting the revision author', () => {
    const row: PageListRow = {
      ...makePage({ path: '/docs/lean', creator: null, lastUpdateUser: null, likerCount: 4 }),
      revision: {
        _id: 'rev-1',
        path: '/docs/lean',
        format: 'markdown',
        createdAt: '2026-05-01T00:00:00.000Z',
        contentType: 'markdown',
        author: { _id: 'u1', username: 'carol', name: 'Carol', email: 'c@example.com', createdAt: '2026-01-01T00:00:00.000Z' },
      },
    };
    render(<PageListItem page={row} />);
    expect(screen.getByTitle('/docs/lean').textContent).toBe('lean');
    expect(screen.getByText('4')).toBeTruthy();
    expect(screen.getByText(/carol/i)).toBeTruthy();
  });

  it('renders the basename as the row title', () => {
    render(<PageListItem page={makePage({ path: '/docs/example' })} />);
    expect(screen.getByTitle('/docs/example').textContent).toBe('example');
  });

  // AC-11/D-2 — like count is read directly from the required
  // `page.likerCount`; there is no `liker` array to fall back to anymore.
  it('displays the like chip count from page.likerCount alone', () => {
    render(<PageListItem page={makePage({ likerCount: 3, commentCount: 0 })} />);
    expect(screen.getByText('3')).toBeTruthy();
  });

  it('hides the reactions row entirely when likerCount and commentCount are both 0', () => {
    render(<PageListItem page={makePage({ likerCount: 0, commentCount: 0 })} />);
    expect(screen.queryByText('0')).toBeNull();
  });

  it('shows both like and comment counts when both are non-zero', () => {
    render(<PageListItem page={makePage({ likerCount: 2, commentCount: 5 })} />);
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText('5')).toBeTruthy();
  });

  // RFC-0020 (AC-CH-6) — artifact is a kind, shown as an icon, never a pill.
  it('shows the artifact icon (not a pill) for a page with the artifact content-type hint', () => {
    render(<PageListItem page={makePage({ contentType: 'artifact' })} />);
    const icon = screen.getByLabelText('HTML artifact page');
    expect(icon).toBeTruthy();
    // Icons and pills are visually distinct implementations — an `<svg>`
    // (lucide) never carries the pill's rounded-badge text content.
    expect(icon.tagName.toLowerCase()).toBe('svg');
  });

  it('does not show the artifact icon for a page without the hint', () => {
    render(<PageListItem page={makePage()} />);
    expect(screen.queryByLabelText('HTML artifact page')).toBeNull();
  });
});

describe('PageListItem — trash row actions under page-level permissions (RFC-0026 M) — AC-12', () => {
  /* The real hooks over a mocked client: a 202 must not run the success path that drops the row from the list. */
  const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  async function renderTrashRow() {
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    render(
      <QueryClientProvider client={client}>
        <PageListItem page={makePage({ _id: 'trashed-1', path: '/trash/docs/example', status: 'deleted' } as Partial<Page>)} variant="trash" />
      </QueryClientProvider>,
    );
    return invalidate;
  }

  async function choose(item: string) {
    const { fireEvent } = await import('@testing-library/react');
    const trigger = screen.getByRole('button', { name: m['page_list.actions_aria']() });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('menuitem', { name: item }));
  }

  it('a restore answered 202 keeps the row and its dialog, and says it has not finished', async () => {
    const { fireEvent, waitFor } = await import('@testing-library/react');
    restorePreview.mockResolvedValue(
      respond(200, {
        mode: 'legacy',
        sameScope: true,
        visiblePageCount: 1,
        visibleAnchorCount: 0,
        canExecute: true,
        allowedStrategies: [],
        previewToken: null,
        effects: [],
        confirmation: {},
      }),
    );
    revert.mockResolvedValue(respond(202, { outcome: 'pending', operationId: 'op-5' }));
    const invalidate = await renderTrashRow();
    await choose(m['page_list.action_restore']());
    fireEvent.click(screen.getByRole('button', { name: m['page_list.confirm_restore_button']() }));
    await waitFor(() => expect(screen.getByText(m['page.hierarchy.pending']())).toBeTruthy());
    expect(revert).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('a delete-forever answered 202 keeps the row and its dialog, and says it has not finished', async () => {
    const { fireEvent, waitFor } = await import('@testing-library/react');
    remove.mockResolvedValue(respond(202, { outcome: 'pending', operationId: 'op-6' }));
    const invalidate = await renderTrashRow();
    await choose(m['page_list.action_delete_forever']());
    fireEvent.click(screen.getByRole('button', { name: m['page_list.confirm_delete_forever_button']() }));
    await waitFor(() => expect(screen.getByText(m['page.hierarchy.pending']())).toBeTruthy());
    expect(remove.mock.calls[0][0]).toMatchObject({ json: { page_id: 'trashed-1', completely: true } });
    expect(invalidate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('PageListItem — deleted author', () => {
  it('shows the deleted label at every width, keeps the row link, and hides the old profile', () => {
    const gone = { _id: 'u-gone', username: '', name: '', email: '', image: null, createdAt: '2026-01-01T00:00:00.000Z', deleted: true as const };
    const { container } = render(<PageListItem page={makePage({ path: '/docs/a/b', creator: gone, lastUpdateUser: null })} />);
    const label = screen.getByText(m['users.deleted_user']());
    expect(label.closest('span')?.className).not.toContain('hidden');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/docs/a/b');
    expect(container.querySelectorAll('a a')).toHaveLength(0);
  });
});
