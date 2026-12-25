import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFeedPage } from '@/lib/test-utils/feed-factories';
import { makeApiResponse, nextLinkMockModule } from '@/lib/test-utils/mocks';

const { preview } = vi.hoisted(() => ({ preview: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClient: { feeds: { preview: { $post: preview } } } }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));

import * as m from '@paraglide/messages.js';
import { type FeedPreviewState, FeedRateLimitError, FeedUnavailableError, FeedValidationError, useFeedPreview } from '@/lib/use-feeds';
import { FeedPreview } from './feed-preview';

const KEY = JSON.stringify({ match: [{ field: 'text' }] });
const rows = (count: number) => makeFeedPage(count).items;

const onRequestMore = vi.fn();
const onRetry = vi.fn();

const renderPreview = (state: Partial<FeedPreviewState>, definitionKey: string | null = KEY) =>
  render(
    <FeedPreview
      state={{ items: [], status: 'ready', definitionKey: KEY, ...state }}
      definitionKey={definitionKey}
      onRequestMore={onRequestMore}
      onRetry={onRetry}
    />,
  );

const more = () => screen.queryByRole('button', { name: m['feeds.builder.preview_more']() });
const statuses = () => screen.getAllByRole('status').map((node) => node.textContent);

afterEach(() => vi.useRealTimers());

describe('FeedPreview', () => {
  it('shows the first four rows as one line each, and no further page once they are filled', () => {
    renderPreview({ items: rows(10), nextCursor: 'next' });

    expect(statuses()).toContain(m['feeds.builder.preview_showing']({ count: 4 }));
    expect(screen.getAllByRole('link')).toHaveLength(4);
    expect(screen.getByTitle('/docs/1')).toHaveAttribute('href', '/docs/1');
    expect(screen.queryByTitle('/docs/5')).not.toBeInTheDocument();
    expect(more()).not.toBeInTheDocument();
  });

  it('tells how many more there are from the count, not from the rows it holds', () => {
    renderPreview({ items: rows(10), count: { value: 30, capped: false } });

    expect(screen.getByText(m['feeds.builder.preview_more_count']({ count: 26 }))).toBeInTheDocument();
  });

  it('tells no number when the rows were not counted', () => {
    renderPreview({ items: rows(10) });

    expect(screen.queryByText(m['feeds.builder.preview_more_count']({ count: 6 }))).not.toBeInTheDocument();
  });

  it('asks for the next page with its cursor', () => {
    renderPreview({ items: rows(1), nextCursor: 'next' });
    fireEvent.click(more() as HTMLElement);

    expect(onRequestMore).toHaveBeenCalledWith('next');
  });

  it('hides the pager once the definition no longer matches the rows', () => {
    renderPreview({ items: rows(1), nextCursor: 'next' }, 'another');

    expect(more()).not.toBeInTheDocument();
  });

  it('distinguishes an empty result from an empty page with more to read', () => {
    const { unmount } = renderPreview({});
    expect(screen.getByText(m['feeds.builder.preview_empty']())).toBeInTheDocument();
    expect(more()).not.toBeInTheDocument();
    unmount();

    renderPreview({ nextCursor: 'next' });
    expect(screen.getByText(m['feeds.builder.preview_empty_page_more']())).toBeInTheDocument();
    expect(more()).toBeInTheDocument();
  });

  it('keeps the rows while loading, and draws a skeleton only after 300ms with none', () => {
    vi.useFakeTimers();
    const { unmount } = renderPreview({ items: rows(2), status: 'loading' });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getAllByRole('link')).toHaveLength(2);
    expect(document.querySelector('.animate-pulse')).toBeNull();
    unmount();

    renderPreview({ status: 'loading', definitionKey: undefined }, null);
    act(() => vi.advanceTimersByTime(299));
    expect(document.querySelector('.animate-pulse')).toBeNull();
    expect(statuses()).toContain(m['feeds.builder.preview_loading']());
    act(() => vi.advanceTimersByTime(1));
    expect(document.querySelectorAll('[aria-hidden] > .flex.items-center')).toHaveLength(4);
  });

  it('says how long to wait after the preview limit', () => {
    renderPreview({ status: 'error', error: new FeedRateLimitError({ status: 429, retryAfterSeconds: 42 }) });

    expect(screen.getByText(m['feeds.builder.preview_limited']({ seconds: 42 }))).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('offers a retry after a timeout', () => {
    renderPreview({ status: 'error', error: new FeedUnavailableError({ status: 503 }) });

    expect(screen.getByRole('alert')).toHaveTextContent(m['feeds.builder.preview_timeout']());
    fireEvent.click(screen.getByRole('button', { name: m['common.retry']() }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('shows no alert for an invalid request', () => {
    renderPreview({ status: 'error', error: new FeedValidationError({ status: 400 }), definitionKey: undefined }, KEY);

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(statuses()).toContain(m['feeds.validation.preview_query']());
  });

  it('notes the conditions this wiki could not apply', () => {
    renderPreview({ items: rows(1), degraded: { clauses: ['match.0'] } });

    expect(screen.getByRole('note')).toHaveTextContent(m['feeds.view.degraded_keyword']());
  });
});

describe('FeedPreview role conditions', () => {
  const key = JSON.stringify({ match: [{ field: 'author', roles: ['Design'] }] });

  it('warns about an unavailable role even with no rows', () => {
    renderPreview({ definitionKey: key, degraded: { clauses: ['match.0.roles'] } }, key);

    const note = screen.getByRole('note');
    expect(note).toHaveTextContent(m['feeds.view.degraded']());
    expect(note).toHaveTextContent(m['feeds.view.degraded_role']());
    expect(screen.getByText(m['feeds.builder.preview_empty']())).toBeInTheDocument();
  });

  it('says role conditions are unsupported for that refusal', () => {
    const error = new FeedValidationError({
      status: 400,
      fieldErrors: { definition: ['definition.match.0.roles: Role conditions require page access policies.'] },
    });
    renderPreview({ status: 'error', error, definitionKey: undefined }, key);

    expect(statuses()).toContain(m['feeds.view.degraded_role_legacy']());
  });

  it('keeps the warning of the first page on append, and clears it on a re-read', async () => {
    const definition = {
      schemaVersion: 1 as const,
      match: [{ field: 'author' as const, roles: ['Design'] }],
      sort: { by: 'updatedAt' as const, dir: 'desc' as const },
    };
    function LivePreview() {
      const { state, request } = useFeedPreview();
      return (
        <>
          <button type="button" onClick={() => void request(definition)}>
            run
          </button>
          <FeedPreview
            state={state}
            definitionKey={state.definitionKey ?? null}
            onRequestMore={(cursor) => void request(definition, cursor)}
            onRetry={onRetry}
          />
        </>
      );
    }
    preview
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1, { degraded: { clauses: ['match.0.roles'] }, nextCursor: 'next' })))
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1)))
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1)));
    render(<LivePreview />);
    const run = () => act(async () => fireEvent.click(screen.getByRole('button', { name: 'run' })));

    await run();
    await act(async () => fireEvent.click(more() as HTMLElement));
    expect(screen.getAllByRole('link')).toHaveLength(2);
    expect(screen.getByRole('note')).toHaveTextContent(m['feeds.view.degraded_role']());

    await run();
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});

describe('FeedPreview keyword failures', () => {
  it.each([
    ['a search failure', new FeedUnavailableError({ status: 503, keywordUnavailableCode: 'unreachable' }), () => m['feeds.view.keyword_error']()],
    [
      'a definition refused for its keyword',
      new FeedValidationError({ status: 400, keywordUnavailableCode: 'rebuild-required' }),
      () => m['feeds.view.keyword_unavailable_rebuild_required'](),
    ],
    ['an unknown code', new FeedUnavailableError({ status: 503, keywordUnavailableCode: 'later' }), () => m['feeds.builder.preview_timeout']()],
  ])('words %s', (_label, error, message) => {
    renderPreview({ status: 'error', error });

    expect(screen.getByText(message())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.builder.preview_empty']())).not.toBeInTheDocument();
  });
});
