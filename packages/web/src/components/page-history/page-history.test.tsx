import type { PageHistoryContentRow, PageHistoryEntry, PageHistoryEventRow, PageUser } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatHistoryDate } from '@/lib/date-utils';
import { PageHistory } from './page-history';

const usePageHistoryMock = vi.fn();
vi.mock('@/lib/use-page-history', () => ({
  usePageHistory: () => usePageHistoryMock(),
}));
vi.mock('./revision-diff', () => ({
  RevisionDiff: ({ fromId, toId }: { fromId: string | null; toId: string }) => <output data-testid="revision-diff">{`${fromId ?? 'empty'}:${toId}`}</output>,
}));

afterEach(() => {
  cleanup();
  usePageHistoryMock.mockReset();
});

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

type ContentRowFixture = PageHistoryContentRow & {
  savedBy?: PageUser | null;
  contributors?: PageUser[];
  editVia?: 'web' | 'oauth' | 'pat';
};

const baseUser = (id: string, name: string): PageUser => ({
  _id: id,
  id,
  username: name.toLowerCase(),
  name,
  email: `${name.toLowerCase()}@example.com`,
  image: null,
  createdAt: '2026-08-20T00:00:00.000Z',
});

const baseContentRow = (overrides: Partial<ContentRowFixture> = {}): ContentRowFixture => ({
  id: overrides.id ?? 'content-1',
  type: 'content_revision',
  revisionId: overrides.revisionId ?? 'rev-1',
  sequence: overrides.sequence === undefined ? 1 : overrides.sequence,
  occurredAt: overrides.occurredAt ?? '2026-08-20T00:00:00.000Z',
  ...(overrides.dateKnown === false ? { dateKnown: false as const } : {}),
  actor: overrides.actor ?? null,
  savedBy: overrides.savedBy,
  contributors: overrides.contributors,
  editVia: overrides.editVia,
  pending: overrides.pending,
});

const baseEventRow = (overrides: Partial<PageHistoryEventRow> = {}): PageHistoryEventRow => ({
  id: overrides.id ?? 'event-1',
  type: 'page_event',
  kind: overrides.kind ?? 'page_renamed',
  payload: overrides.payload ?? {},
  operationId: overrides.operationId ?? null,
  sequence: overrides.sequence ?? 1,
  occurredAt: overrides.occurredAt ?? '2026-08-20T00:00:00.000Z',
  actor: overrides.actor ?? null,
  subtree: overrides.subtree,
  pending: overrides.pending,
});

function mockHistory(entries: PageHistoryEntry[], overrides: Partial<ReturnType<typeof usePageHistoryMock>> = {}) {
  usePageHistoryMock.mockReturnValue({
    entries,
    tracking: { state: 'untracked' },
    isLoading: false,
    isError: false,
    error: null,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
    ...overrides,
  });
}

describe('PageHistory merged timeline', () => {
  it('shows different authors on adjacent revision and event rows', () => {
    const alice = baseUser('alice-id', 'Alice');
    const bob = baseUser('bob-id', 'Bob');
    mockHistory([
      baseContentRow({ id: 'content-new', revisionId: 'revision-new', savedBy: alice }),
      baseEventRow({ id: 'event-between', kind: 'visibility_changed', actor: bob }),
      baseContentRow({ id: 'content-old', revisionId: 'revision-old', savedBy: alice }),
    ]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    const revisionAuthor = screen.getAllByText('Alice')[0];
    const eventActor = screen.getByText('Bob');
    expect(revisionAuthor.closest('tr')).not.toBe(eventActor.closest('tr'));
  });

  it('shows contributors, deleted ones by the shared label, even when the saver is unknown', () => {
    const gone: PageUser = { ...baseUser('gone-id', 'Gone'), name: '', username: '', email: '', deleted: true };
    mockHistory([baseContentRow({ id: 'content-1', revisionId: 'rev-1', savedBy: null, contributors: [gone, baseUser('alice-id', 'Alice')] })]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.getByText(m['page_history.unknown_author']())).toBeDefined();
    const names = new Intl.ListFormat('ja', { style: 'long', type: 'conjunction' }).format([m['users.deleted_user'](), 'Alice']);
    expect(screen.getByText(m['collab.history_with_others']({ names }))).toBeDefined();
    expect(screen.getByRole('radio', { name: m['page_history.select_from']({ revision: 'rev-1'.slice(-8) }) })).toBeDefined();
  });

  it('renders metadata events without a subtree badge when no subtree operation exists', () => {
    mockHistory([
      baseEventRow({ id: 'rename-event', kind: 'page_renamed', actor: null }),
      baseContentRow({ id: 'content-new', revisionId: 'rev-new' }),
      baseContentRow({ id: 'content-old', revisionId: 'rev-old' }),
    ]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.getByText('不明なユーザー')).toBeDefined();
    expect(screen.getByText('ページ名を変更しました')).toBeDefined();
    expect(screen.queryByText('サブツリー')).toBeNull();
    expect(screen.getByTestId('revision-diff')).toHaveTextContent('rev-old:rev-new');
  });

  it('keeps metadata rows out of revision selection and uses stable content ids for the default pair', () => {
    mockHistory([
      baseContentRow({ id: 'content-new', revisionId: 'revision-new' }),
      baseEventRow({ id: 'event-between', kind: 'visibility_changed' }),
      baseContentRow({ id: 'content-old', revisionId: 'revision-old' }),
    ]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.getAllByRole('radio')).toHaveLength(4);
    expect(screen.queryByRole('radio', { name: /event-between/i })).toBeNull();
    expect(screen.getByTestId('revision-diff')).toHaveTextContent('revision-old:revision-new');
    const selectedTo = screen.getByRole('radio', { name: 'リビジョン sion-new を To に選択' });
    const selectedFrom = screen.getByRole('radio', { name: 'リビジョン sion-old を From に選択' });
    expect(selectedTo).toBeChecked();
    expect((selectedTo as HTMLInputElement).value).toBe('content-new');
    expect(selectedFrom).toBeChecked();
    expect((selectedFrom as HTMLInputElement).value).toBe('content-old');
  });

  it('initializes a default pair after loading an older content row on the next page', () => {
    mockHistory([baseContentRow({ id: 'content-new', revisionId: 'revision-new' })], { hasNextPage: true });

    const { rerender } = render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });
    expect(screen.queryByTestId('revision-diff')).toBeNull();

    mockHistory([baseContentRow({ id: 'content-new', revisionId: 'revision-new' }), baseContentRow({ id: 'content-old', revisionId: 'revision-old' })]);
    rerender(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }));

    expect(screen.getByTestId('revision-diff')).toHaveTextContent('revision-old:revision-new');
  });

  it('compares a lone content row against empty only after pagination is exhausted', () => {
    mockHistory([baseContentRow({ id: 'content-only', revisionId: 'revision-only' })]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.getByTestId('revision-diff')).toHaveTextContent('empty:revision-only');
  });

  it('updates the compared pair as soon as a revision radio changes', () => {
    mockHistory([
      baseContentRow({ id: 'content-new', revisionId: 'revision-new' }),
      baseContentRow({ id: 'content-middle', revisionId: 'revision-middle' }),
      baseContentRow({ id: 'content-old', revisionId: 'revision-old' }),
    ]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    fireEvent.click(screen.getByRole('radio', { name: 'リビジョン sion-old を From に選択' }));

    expect(screen.getByTestId('revision-diff')).toHaveTextContent('revision-old:revision-new');
  });

  it('does not render a compare button', () => {
    mockHistory([baseContentRow({ id: 'content-new', revisionId: 'revision-new' }), baseContentRow({ id: 'content-old', revisionId: 'revision-old' })]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.queryByRole('button', { name: '比較' })).toBeNull();
    expect(screen.queryByRole('button', { name: '差分を更新' })).toBeNull();
  });

  it('keeps the selected pair when an older page appends more content rows', () => {
    mockHistory([
      baseContentRow({ id: 'content-new', revisionId: 'revision-new' }),
      baseContentRow({ id: 'content-middle', revisionId: 'revision-middle' }),
      baseContentRow({ id: 'content-old', revisionId: 'revision-old' }),
    ]);

    const { rerender } = render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });
    fireEvent.click(screen.getByRole('radio', { name: 'リビジョン sion-old を From に選択' }));

    mockHistory([
      baseContentRow({ id: 'content-new', revisionId: 'revision-new' }),
      baseContentRow({ id: 'content-middle', revisionId: 'revision-middle' }),
      baseContentRow({ id: 'content-old', revisionId: 'revision-old' }),
      baseContentRow({ id: 'content-ancient', revisionId: 'revision-ancient' }),
    ]);
    rerender(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }));

    expect(screen.getByTestId('revision-diff')).toHaveTextContent('revision-old:revision-new');
    expect(screen.getByRole('radio', { name: 'リビジョン sion-old を From に選択' })).toBeChecked();
  });

  it('disables choices that would invert the older-to-newer diff direction', () => {
    mockHistory([
      baseContentRow({ id: 'content-new', revisionId: 'revision-new' }),
      baseContentRow({ id: 'content-middle', revisionId: 'revision-middle' }),
      baseContentRow({ id: 'content-old', revisionId: 'revision-old' }),
    ]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.getByRole('radio', { name: 'リビジョン sion-new を From に選択' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'リビジョン sion-old を To に選択' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'リビジョン sion-old を From に選択' })).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'リビジョン sion-new を To に選択' })).toBeEnabled();
  });

  it('shows the tracking boundary before legacy content rows', () => {
    mockHistory(
      [
        baseContentRow({ id: 'tracked', revisionId: 'revision-tracked', sequence: 1 }),
        baseContentRow({ id: 'legacy', revisionId: 'revision-legacy', sequence: null }),
      ],
      { tracking: { state: 'ready', trackingStartedAt: '2026-08-20T00:00:00.000Z' } },
    );

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.getByText('これより前は記録開始前の履歴です')).toBeDefined();
  });

  it('preserves saved-by, contributors, and API-token attribution on content rows', () => {
    const alice = baseUser('alice-id', 'Alice');
    const bob = baseUser('bob-id', 'Bob');
    mockHistory([
      baseContentRow({ id: 'content-new', revisionId: 'revision-new', actor: bob, savedBy: alice, contributors: [alice, bob], editVia: 'oauth' }),
      baseContentRow({ id: 'content-old', revisionId: 'revision-old', actor: bob }),
    ]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.getByText('Alice')).toBeDefined();
    const withOthers = screen.getByText('(Bob と共同)');
    expect(withOthers.textContent).not.toContain('Alice');
    expect(screen.getByLabelText('OAuth トークンを用いた API 経由での更新です')).toBeDefined();
  });

  it('links each content row to its revision deep link', () => {
    mockHistory([baseContentRow({ id: 'content-new', revisionId: 'revision-new' }), baseContentRow({ id: 'content-old', revisionId: 'revision-old' })]);

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    expect(screen.getByRole('link', { name: 'sion-new' })).toHaveAttribute('href', '/some/page?revision_id=revision-new');
  });

  it('AC-04: an artifact page history still lists its revisions with deep links to each version, and offers no body-edit control', () => {
    // The timeline rows carry no body, so an artifact page's history is the same shape: view and navigation only.
    mockHistory([baseContentRow({ id: 'content-new', revisionId: 'artifact-rev-new' }), baseContentRow({ id: 'content-old', revisionId: 'artifact-rev-old' })]);

    render(createElement(PageHistory, { pageId: 'artifact-page-1', pagePath: '/team/artifact-page' }), { wrapper: makeWrapper() });

    expect(screen.getByRole('link', { name: '-rev-new' })).toHaveAttribute('href', '/team/artifact-page?revision_id=artifact-rev-new');
    expect(screen.getByRole('link', { name: '-rev-old' })).toHaveAttribute('href', '/team/artifact-page?revision_id=artifact-rev-old');
    expect(screen.queryByRole('button', { name: m['page.action_edit']() })).toBeNull();
  });

  it('loads the next page of timeline entries', () => {
    const fetchNextPage = vi.fn();
    mockHistory([baseContentRow({ id: 'content-new', revisionId: 'revision-new' })], { hasNextPage: true, fetchNextPage });

    render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });
    fireEvent.click(screen.getByRole('button', { name: '履歴をさらに読み込む' }));

    expect(fetchNextPage).toHaveBeenCalledOnce();
  });

  describe('a page with a long history', () => {
    const rows = (count: number) =>
      Array.from({ length: count }, (_, index) => baseContentRow({ id: `content-${index}`, revisionId: `revision-${String(index).padStart(8, '0')}` }));
    const loadMore = () => screen.queryByRole('button', { name: m['page_history.load_more']() });
    const shownRevisions = () => screen.getAllByRole('link').length;

    it('lists the newest 10 entries first and the rest of the loaded ones on request, without another fetch', () => {
      const fetchNextPage = vi.fn();
      mockHistory(rows(31), { fetchNextPage });
      render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

      expect(shownRevisions()).toBe(10);
      expect(screen.getByRole('link', { name: '00000009' })).toBeDefined();
      expect(screen.queryByRole('link', { name: '00000010' })).toBeNull();

      fireEvent.click(loadMore() as HTMLElement);

      expect(shownRevisions()).toBe(31);
      expect(fetchNextPage).not.toHaveBeenCalled();
      expect(loadMore()).toBeNull();
    });

    it('fetches older entries once every loaded one is listed', () => {
      const fetchNextPage = vi.fn();
      mockHistory(rows(50), { hasNextPage: true, fetchNextPage });
      render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

      fireEvent.click(loadMore() as HTMLElement);
      expect(fetchNextPage).not.toHaveBeenCalled();
      fireEvent.click(loadMore() as HTMLElement);
      expect(fetchNextPage).toHaveBeenCalledOnce();
    });

    it('offers nothing more when exactly 10 entries exist', () => {
      mockHistory(rows(10));
      render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

      expect(shownRevisions()).toBe(10);
      expect(loadMore()).toBeNull();
    });

    it('compares the latest two revisions even when other events push the older one out of the first 10 entries', () => {
      const events = Array.from({ length: 12 }, (_, index) => baseEventRow({ id: `event-${index}`, kind: 'visibility_changed' }));
      mockHistory([
        baseContentRow({ id: 'content-new', revisionId: 'revision-new' }),
        ...events,
        baseContentRow({ id: 'content-old', revisionId: 'revision-old' }),
      ]);
      render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

      expect(shownRevisions()).toBe(1);
      expect(screen.getByTestId('revision-diff')).toHaveTextContent('revision-old:revision-new');
    });

    it('goes back to 10 entries when another page is shown', () => {
      mockHistory(rows(31));
      const { rerender } = render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });
      fireEvent.click(loadMore() as HTMLElement);
      rerender(createElement(PageHistory, { pageId: 'page-2', pagePath: '/other/page' }));

      expect(shownRevisions()).toBe(10);
    });
  });
});

describe('PageHistory unknown dates', () => {
  it('shows Date unknown in place of the date and its title, keeping author, link and selection, while known rows keep theirs', () => {
    mockHistory([
      baseContentRow({ id: 'content-new', revisionId: 'revision-new', savedBy: baseUser('alice-id', 'Alice'), dateKnown: false }),
      baseEventRow({ id: 'event-between', kind: 'visibility_changed', occurredAt: '2026-08-19T00:00:00.000Z' }),
      baseContentRow({ id: 'content-old', revisionId: 'revision-old', occurredAt: '2026-08-18T00:00:00.000Z' }),
    ]);

    const { container } = render(createElement(PageHistory, { pageId: 'page-1', pagePath: '/some/page' }), { wrapper: makeWrapper() });

    const label = m['page_history.date_unknown']();
    const unknown = screen.getByText(label);
    expect(unknown.getAttribute('title')).toBe(label);
    const row = unknown.closest('tr') as HTMLTableRowElement;
    expect(row.textContent).toContain('Alice');
    expect(row.textContent).not.toContain('2026');
    expect(row.querySelector('[datetime]')).toBeNull();
    expect(screen.getByTitle(m['page_history.open_revision']({ revision: 'revision-new' })).getAttribute('href')).toBe('/some/page?revision_id=revision-new');
    expect(screen.getByRole('radio', { name: m['page_history.select_to']({ revision: 'revision-new'.slice(-8) }) })).toBeChecked();
    expect(screen.getAllByText(label)).toHaveLength(1);
    expect(container.textContent).toContain(formatHistoryDate('2026-08-18T00:00:00.000Z'));
  });
});
