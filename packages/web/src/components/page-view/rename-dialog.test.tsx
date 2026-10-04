import type { PageWithRevision } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenamePageResult, RenamePageVariables } from '@/lib/use-page-mutations';

const { mutateAsync, replace, usePageList, useRenamePage, useRenameSubtree } = vi.hoisted(() => ({
  mutateAsync: vi.fn<(variables: RenamePageVariables) => Promise<RenamePageResult>>(),
  replace: vi.fn(),
  usePageList: vi.fn(),
  useRenamePage: vi.fn(),
  useRenameSubtree: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
vi.mock('@/lib/notify', () => ({ notify: { info: vi.fn() } }));
vi.mock('@/lib/use-page-list', () => ({ usePageList }));
vi.mock('@/lib/use-page-mutations', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-page-mutations')>('@/lib/use-page-mutations');
  return { ...actual, useRenamePage, useRenameSubtree };
});

import { renderMdastToReactNode } from '@/components/editor/render-mdast';
import { RenameDialog } from './rename-dialog';

const page = {
  _id: 'page-1',
  path: '/docs/original',
  revision: { _id: 'revision-1', path: '/docs/original', body: 'body', format: 'markdown', createdAt: '2026-08-20T00:00:00.000Z' },
  creator: null,
  lastUpdateUser: null,
  commentCount: 0,
  createdAt: '2026-08-20T00:00:00.000Z',
  updatedAt: '2026-08-20T00:00:00.000Z',
  likerCount: 0,
  seenUsersCount: 0,
} as PageWithRevision;

beforeEach(() => {
  mutateAsync.mockResolvedValue({ page: { ...page, path: '/docs/renamed' }, renamedCount: 1 });
  useRenamePage.mockReturnValue({ mutateAsync, isPending: false });
  useRenameSubtree.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  usePageList.mockReturnValue({ data: { pages: [] } });
});

describe('RenameDialog', () => {
  it('AC-17: sends a fresh idempotency key for each rename action', async () => {
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(m['page.rename.new_path']()), { target: { value: '/docs/renamed' } });
    const submit = screen.getByRole('button', { name: m['page.rename.submit']() });

    fireEvent.click(submit);
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    fireEvent.click(submit);
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));

    const firstKey = mutateAsync.mock.calls[0][0].idempotencyKey;
    const secondKey = mutateAsync.mock.calls[1][0].idempotencyKey;
    expect(firstKey).not.toBe(secondKey);
  });
});

/**
 * RFC-0026 §13 C-1 — a page body may already hold headings whose ids equal
 * the dialog's old fixed field ids (or a generated `useId` value). Focus,
 * selection and every label must still reach the dialog's own fields.
 */
describe('RenameDialog — field references survive lookalike body headings', () => {
  /**
   * The body goes through the real page pipeline: lookalike fixed names
   * survive as heading ids (nothing looks them up any more), and every
   * generated-id lookalike is removed by the body policy (H-5).
   */
  function mountLookalikeBody() {
    const html =
      '<h2 id="rename-new-path">body</h2><h2 id="rename-current-path">body</h2><h2 id="rename-include-descendants">body</h2>' +
      Array.from({ length: 64 }, (_, i) => `<h2 id="_r_${i.toString(32)}_">g</h2><h2 id="_R_${i.toString(32)}_">G</h2>`).join('');
    const node = renderMdastToReactNode({ type: 'root', children: [{ type: 'html', value: html }] }, { sectionWrap: false, components: {} });
    const { container } = render(<div data-testid="body">{node}</div>);
    expect(container.querySelectorAll('[id^="_r_"], [id^="_R_"]')).toHaveLength(0);
    return container;
  }

  it('focuses the new-path input and selects only the leaf, even with a same-named body heading mounted first', async () => {
    const body = mountLookalikeBody();
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    expect(body.querySelector('[id="rename-new-path"]')).not.toBeNull();
    const input = screen.getByLabelText(m['page.rename.new_path']()) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.selectionStart).toBe('/docs/'.length);
    expect(input.selectionEnd).toBe('/docs/original'.length);
  });

  it('every label is tied to its own field, never to a body heading', () => {
    const body = mountLookalikeBody();
    usePageList.mockReturnValue({ data: { pages: [{ path: '/docs/original/child' }] } });
    render(<RenameDialog page={page} open onOpenChange={vi.fn()} />);
    const labels = Array.from(document.querySelectorAll('[role="dialog"] label')) as HTMLLabelElement[];
    expect(labels.length).toBeGreaterThanOrEqual(3);
    for (const label of labels) {
      expect(label.control).not.toBeNull();
      expect(label.control?.closest('[role="dialog"]')).not.toBeNull();
      expect(body.contains(label.control)).toBe(false);
      expect(label.htmlFor).not.toMatch(/^rename-/);
    }
    expect(screen.getByLabelText(m['page.rename.current_path']())).toHaveValue('/docs/original');
    expect(screen.getByRole('switch', { name: m['page.rename.include_descendants']() })).toBeTruthy();
  });
});
