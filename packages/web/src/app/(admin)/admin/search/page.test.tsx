import * as m from '@paraglide/messages.js';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import AdminSearchPage from './page';

const useAdminSearch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/use-admin-search', () => ({ useAdminSearch }));

const show = (
  driverName: string,
  keywordFeeds?: { available: boolean; unavailableCode?: string; indexLagMs?: number },
  supportsRebuild = driverName !== 'mongo',
) => {
  const active = {
    driverName,
    pluginName: `@crowi/plugin-search-${driverName}`,
    supportsRebuild,
    ...(keywordFeeds ? { keywordFeeds } : {}),
  };
  useAdminSearch.mockReturnValue({ data: { active, drivers: [] }, isLoading: false, error: null });
  return render(<AdminSearchPage />);
};

afterEach(() => cleanup());

describe('AdminSearchPage keyword feeds', () => {
  it.each([
    ['unsupported', () => m['admin.search.keyword_unsupported']()],
    ['rebuild-required', () => m['admin.search.keyword_rebuild_required']()],
    ['not-configured', () => m['admin.search.keyword_not_configured']()],
    ['unreachable', () => m['admin.search.keyword_unreachable']()],
  ])('explains %s, naming the rebuild command only when a rebuild is what is missing', (unavailableCode, note) => {
    show('elasticsearch', { available: false, unavailableCode });
    expect(screen.getByText(note())).toBeDefined();
    // The general hint at the foot of the page always names it once.
    expect(screen.getAllByText('crowi-admin rebuild search')).toHaveLength(unavailableCode === 'rebuild-required' ? 2 : 1);
  });

  it('points an indexed driver at the search work and the recovery guide', () => {
    show('opensearch', { available: true, indexLagMs: 10_000 });
    expect(screen.getByText(m['admin.search.keyword_available']())).toBeDefined();
    expect(screen.getByText('crowi-admin rebuild search-work')).toBeDefined();
    expect(screen.getByRole('link', { name: m['admin.search.search_work_guide']() }).getAttribute('href')).toMatch(/\/docs\/operations\/search-setup$/);
  });

  it.each([true, false])('decides the search work note by rebuild support, not by the driver name (%s)', (supportsRebuild) => {
    show('third-party', { available: true, indexLagMs: 0 }, supportsRebuild);
    expect(screen.queryByText('crowi-admin rebuild search-work') !== null).toBe(supportsRebuild);
  });

  it('shows no search work note for the mongo driver', () => {
    show('mongo', { available: true, indexLagMs: 0 });
    expect(screen.getByText(m['admin.search.keyword_available']())).toBeDefined();
    expect(screen.queryByText('crowi-admin rebuild search-work')).toBeNull();
  });

  it('says nothing about keyword feeds when the api does not report them', () => {
    show('elasticsearch');
    expect(screen.queryByText(m['admin.search.keyword_available']())).toBeNull();
    expect(screen.queryByText('crowi-admin rebuild search-work')).toBeNull();
  });
});
