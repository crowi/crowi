import type { Revision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchMediaImpl } from '@/lib/test-utils/mocks';
import { WIDE_VIEWPORT_QUERY } from '@/lib/use-wide-viewport';
import { RevisionDiff } from './revision-diff';

// The real diff viewer depends on @emotion + a web worker and is loaded via
// `next/dynamic`; stub it with a component that surfaces the props we care
// about (`showDiffOnly` / `extraLinesSurroundingDiff`) as data attributes so
// the toggle test can assert on them without needing the real diff computation.
vi.mock('react-diff-viewer-continued', () => ({
  DiffMethod: { LINES: 'LINES' },
  default: (props: { oldValue?: string; newValue?: string; splitView?: boolean; showDiffOnly?: boolean; extraLinesSurroundingDiff?: number }) => (
    <div
      data-testid="diff-viewer"
      data-old-value={props.oldValue}
      data-new-value={props.newValue}
      data-split-view={String(props.splitView)}
      data-show-diff-only={String(props.showDiffOnly)}
      data-extra-lines-surrounding-diff={String(props.extraLinesSurroundingDiff)}
    />
  ),
}));

const useRevisionPairMock = vi.fn();
vi.mock('@/lib/use-page-revisions', () => ({
  useRevisionPair: (...args: unknown[]) => useRevisionPairMock(...args),
}));

afterEach(() => {
  cleanup();
  useRevisionPairMock.mockReset();
});

const baseRevision = (overrides: Partial<Revision>): Revision => ({
  _id: overrides._id ?? 'rev-1',
  path: '/some/page',
  body: overrides.body ?? '',
  format: 'markdown',
  createdAt: overrides.createdAt ?? new Date().toISOString(),
  contentType: 'markdown',
  ...overrides,
});

function mockRevisions(revisions: Revision[]) {
  useRevisionPairMock.mockImplementation((fromId: string | null, toId: string) => ({
    revisions,
    displayedFromId: fromId,
    displayedToId: toId,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }));
}

describe('RevisionDiff fold toggle', () => {
  // The split/unified control only exists at >=768px (see the narrow-viewport
  // describe below), so these tests pin a wide viewport. `restoreMocks: true`
  // undoes the spy after each test, hence beforeEach rather than a one-off.
  beforeEach(() => {
    vi.spyOn(window, 'matchMedia').mockImplementation(matchMediaImpl((query) => query === WIDE_VIEWPORT_QUERY));
  });

  it('keeps the previous diff visible while a newly selected pair is fetching', async () => {
    const previousRevisions = [baseRevision({ _id: 'rev-A', body: 'before' }), baseRevision({ _id: 'rev-B', body: 'previous result' })];
    mockRevisions(previousRevisions);

    const { rerender } = render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-B' }));
    expect((await screen.findByTestId('diff-viewer')).dataset.newValue).toBe('previous result');

    useRevisionPairMock.mockReturnValue({
      revisions: previousRevisions,
      displayedFromId: 'rev-A',
      displayedToId: 'rev-B',
      isLoading: false,
      isFetching: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    rerender(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-C' }));

    expect(screen.getByTestId('diff-viewer').dataset.newValue).toBe('previous result');
    expect(screen.getByText('rev-B')).toBeDefined();
    expect(screen.getByRole('status', { name: 'リビジョンを読み込み中...' })).toBeDefined();
  });

  it('shows the loading state on the first load when there is no previous diff', () => {
    useRevisionPairMock.mockReturnValue({
      revisions: null,
      displayedFromId: null,
      displayedToId: null,
      isLoading: true,
      isFetching: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });

    render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-B' }));

    expect(screen.getByRole('status')).toHaveTextContent('リビジョンを読み込み中...');
    expect(screen.queryByTestId('diff-viewer')).toBeNull();
  });

  it('defaults to fold view (showDiffOnly=true) and flips to showAllLines on toggle click', async () => {
    mockRevisions([baseRevision({ _id: 'rev-A', body: 'line1\nline2\nline3\n' }), baseRevision({ _id: 'rev-B', body: 'line1\nCHANGED\nline3\n' })]);

    render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-B' }));

    const viewer = await screen.findByTestId('diff-viewer');
    expect(viewer.dataset.showDiffOnly).toBe('true');
    expect(viewer.dataset.extraLinesSurroundingDiff).toBe('3');

    fireEvent.click(screen.getByRole('button', { name: '変更のない行も全て表示' }));

    expect((await screen.findByTestId('diff-viewer')).dataset.showDiffOnly).toBe('false');
    expect(screen.getByRole('button', { name: '変更のある行のみ表示' })).toBeDefined();

    // Toggling back returns to the fold view.
    fireEvent.click(screen.getByRole('button', { name: '変更のある行のみ表示' }));
    expect((await screen.findByTestId('diff-viewer')).dataset.showDiffOnly).toBe('true');
  });

  it('works the same way in unified view (split/unified toggle is independent of the fold toggle)', async () => {
    mockRevisions([baseRevision({ _id: 'rev-A', body: 'line1\nline2\n' }), baseRevision({ _id: 'rev-B', body: 'line1\nCHANGED\n' })]);

    render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-B' }));
    await screen.findByTestId('diff-viewer');

    // Switch to unified view first.
    fireEvent.click(screen.getByRole('button', { name: '統合表示' }));
    expect(screen.getByRole('button', { name: '並列表示' })).toBeDefined();

    // Fold toggle still works after the view-mode switch.
    fireEvent.click(screen.getByRole('button', { name: '変更のない行も全て表示' }));
    expect((await screen.findByTestId('diff-viewer')).dataset.showDiffOnly).toBe('false');
  });

  it('resets showAllLines back to fold view when the revision pair changes (no key remount)', async () => {
    mockRevisions([
      baseRevision({ _id: 'rev-A', body: 'line1\nline2\nline3\n' }),
      baseRevision({ _id: 'rev-B', body: 'line1\nCHANGED\nline3\n' }),
      baseRevision({ _id: 'rev-C', body: 'line1\nline2\nOTHER\n' }),
    ]);

    const { rerender } = render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-B' }));

    fireEvent.click(await screen.findByRole('button', { name: '変更のない行も全て表示' }));
    expect((await screen.findByTestId('diff-viewer')).dataset.showDiffOnly).toBe('false');

    // RevisionDiff is not remounted (page-history.tsx renders it without a
    // `key`), so the parent switching to a different revision pair must be
    // what resets the "show all lines" choice — otherwise it would leak into
    // an unrelated comparison.
    rerender(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-C' }));

    expect((await screen.findByTestId('diff-viewer')).dataset.showDiffOnly).toBe('true');
    expect(screen.getByRole('button', { name: '変更のない行も全て表示' })).toBeDefined();
  });

  it('shows a "no changes" message instead of the diff container for an identical revision pair', async () => {
    mockRevisions([baseRevision({ _id: 'rev-A', body: 'same\nbody\n' }), baseRevision({ _id: 'rev-B', body: 'same\nbody\n' })]);

    render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-B' }));

    expect(await screen.findByText('このリビジョン間に変更はありません')).toBeDefined();
    expect(screen.queryByTestId('diff-viewer')).toBeNull();
    // The fold/show-all toggle is meaningless with no diff to fold, so it
    // is hidden; the split/unified toggle still applies.
    expect(screen.queryByRole('button', { name: '変更のない行も全て表示' })).toBeNull();
    expect(screen.getByRole('button', { name: '統合表示' })).toBeDefined();
  });
});

describe('RevisionDiff on a narrow viewport', () => {
  // jsdom's default matchMedia reports "no match", which is exactly the
  // narrow (<768px) case — no stub needed here.
  it('renders unified and offers no split/unified toggle', async () => {
    mockRevisions([baseRevision({ _id: 'rev-A', body: 'line1\nline2\n' }), baseRevision({ _id: 'rev-B', body: 'line1\nCHANGED\n' })]);

    render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-B' }));

    expect((await screen.findByTestId('diff-viewer')).dataset.splitView).toBe('false');
    expect(screen.queryByRole('button', { name: '統合表示' })).toBeNull();
    expect(screen.queryByRole('button', { name: '並列表示' })).toBeNull();
    // The fold toggle is unaffected — it is useful at every width.
    expect(screen.getByRole('button', { name: '変更のない行も全て表示' })).toBeDefined();
  });
});

describe('RevisionDiff unknown dates', () => {
  const label = () => m['page_history.date_unknown']();
  const unknown = (id: string) => baseRevision({ _id: id, dateKnown: false, createdAt: '2026-01-02T00:00:00.000Z' });

  it.each([
    ['from', [unknown('rev-A'), baseRevision({ _id: 'rev-B' })], 1],
    ['to', [baseRevision({ _id: 'rev-A' }), unknown('rev-B')], 1],
    ['both', [unknown('rev-A'), unknown('rev-B')], 2],
    ['neither', [baseRevision({ _id: 'rev-A' }), baseRevision({ _id: 'rev-B' })], 0],
  ])('labels the unknown side (%s) and shows no date', (_side, revisions, count) => {
    mockRevisions(revisions);
    const { container } = render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-B' }));
    expect(screen.queryAllByText(label())).toHaveLength(count);
    for (const node of screen.queryAllByText(label())) expect(node.getAttribute('title')).toBe(label());
    expect(container.textContent).not.toContain('2026');
  });

  it('adds no label to the empty initial side', () => {
    mockRevisions([unknown('rev-B')]);
    render(createElement(RevisionDiff, { fromId: null, toId: 'rev-B' }));
    expect(screen.getAllByText(label())).toHaveLength(1);
  });

  it('labels the pair on screen, not the one still loading', () => {
    useRevisionPairMock.mockReturnValue({
      revisions: [baseRevision({ _id: 'rev-A' }), unknown('rev-B')],
      displayedFromId: 'rev-A',
      displayedToId: 'rev-B',
      isLoading: false,
      isFetching: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
    render(createElement(RevisionDiff, { fromId: 'rev-A', toId: 'rev-C' }));
    expect(screen.getByText(label()).parentElement?.textContent).toContain('rev-B');
  });
});
