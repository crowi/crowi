import type { PageChildSegment } from '@crowi/api-contract';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The month expansion's rendering half. `sidebar-paths.test.ts` pins which
 * path has a month and how a deep response is grouped; this pins what the
 * tree does with that — which days open, where each day's rows come from,
 * and what depth each level is fetched at.
 */

const { usePageChildrenLevels } = vi.hoisted(() => ({ usePageChildrenLevels: vi.fn() }));
vi.mock('@/lib/use-page-children', () => ({ usePageChildrenLevels }));

import { SidebarTree } from './sidebar-tree';

const dir = (path: string, count = 1): PageChildSegment => ({
  segment: path.replace(/\/$/, '').split('/').pop() as string,
  path,
  isPage: false,
  hasPortal: false,
  count,
  pageAccess: null,
  portalAccess: null,
});

const page = (path: string): PageChildSegment => ({ ...dir(path, 0), isPage: true });

/** A directory that exists only because a portal page was saved at it. */
const emptyDir = (path: string): PageChildSegment => ({ ...dir(path, 0), hasPortal: true });

/** Serve `levels` positionally, and record the depth asked for at each level. */
const serveLevels = (levels: PageChildSegment[][]) => {
  const requestedDepths: number[][] = [];
  usePageChildrenLevels.mockImplementation((_paths: string[], depths: number[] = []) => {
    requestedDepths.push(depths);
    return levels.map((children) => ({ data: { children }, isPending: false, isLoading: false }));
  });
  return { lastDepths: () => requestedDepths[requestedDepths.length - 1] };
};

beforeEach(() => usePageChildrenLevels.mockReset());
afterEach(cleanup);

describe('SidebarTree while the next path loads', () => {
  // /xxx/yyy/zz and /xxx/yyy/aa share their ancestors' levels; only the
  // deepest one (the node's own children) is new, as on most page changes.
  const ancestors = [dir('/xxx/yyy/', 2)];
  const siblings = [page('/xxx/yyy/aa/'), page('/xxx/yyy/zz/')];
  // Pending with no fetch running — a query paused while offline. TanStack
  // Query reports that as `isLoading: false`, yet there is still no data.
  const loadingOwnChildren = () =>
    usePageChildrenLevels.mockImplementation(() => [
      { data: { children: ancestors }, isPending: false, isLoading: false },
      { data: { children: siblings }, isPending: false, isLoading: false },
      { data: undefined, isPending: true, isLoading: false },
    ]);

  it('keeps drawing the tree it last showed instead of dropping to a skeleton', () => {
    serveLevels([ancestors, siblings, []]);
    const { rerender } = render(<SidebarTree path="/xxx/yyy/zz" />);

    loadingOwnChildren();
    rerender(<SidebarTree path="/xxx/yyy/aa" />);
    expect(screen.getByText('zz').closest('a')?.getAttribute('aria-current')).toBe('page');
    expect(screen.getByText('aa')).toBeTruthy();
  });

  it('moves over to the new tree once its levels are in', () => {
    serveLevels([ancestors, siblings, []]);
    const { rerender } = render(<SidebarTree path="/xxx/yyy/zz" />);
    loadingOwnChildren();
    rerender(<SidebarTree path="/xxx/yyy/aa" />);

    serveLevels([ancestors, siblings, []]);
    rerender(<SidebarTree path="/xxx/yyy/aa" />);
    expect(screen.getByText('aa').closest('a')?.getAttribute('aria-current')).toBe('page');
    expect(screen.getByText('zz').closest('a')?.getAttribute('aria-current')).toBeNull();
  });

  it('shows the skeleton on a first load, with no tree to keep', () => {
    loadingOwnChildren();
    const { container } = render(<SidebarTree path="/xxx/yyy/aa" />);
    expect(container.querySelector('a')).toBeNull();
  });
});

describe('SidebarTree around a folder that is also a page', () => {
  // `/xxx/yyy/aa` is a page AND the folder holding `/xxx/yyy/aa/bb`, so the
  // tree draws it as the folder `aa/` (linking to the `/xxx/yyy/aa/` listing).
  const aaFolderPage = (): PageChildSegment => ({ ...page('/xxx/yyy/aa/'), count: 1 });

  it("keeps the folder's own page reachable while a page inside it is open", () => {
    // /xxx/yyy/aa/bb → levels ['/xxx/yyy/', '/xxx/yyy/aa/', '/xxx/yyy/aa/bb/'].
    serveLevels([[aaFolderPage(), page('/xxx/yyy/zz/')], [page('/xxx/yyy/aa/bb/')], []]);
    render(<SidebarTree path="/xxx/yyy/aa/bb" />);
    const link = screen.getByText('aa').closest('a');
    expect(link?.getAttribute('href')).toBe('/xxx/yyy/aa');
    expect(link?.getAttribute('aria-current')).toBeNull();
  });

  it('still highlights only the page being viewed', () => {
    serveLevels([[aaFolderPage(), page('/xxx/yyy/zz/')], [page('/xxx/yyy/aa/bb/')], []]);
    const { container } = render(<SidebarTree path="/xxx/yyy/aa/bb" />);
    const current = container.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0].textContent).toBe('bb');
  });

  it('leaves the folder collapsed, with no page row, while a sibling is open', () => {
    // /xxx/yyy/zz → levels ['/xxx/', '/xxx/yyy/', '/xxx/yyy/zz/'].
    serveLevels([[dir('/xxx/yyy/', 3)], [aaFolderPage(), page('/xxx/yyy/zz/')], []]);
    render(<SidebarTree path="/xxx/yyy/zz" />);
    expect(screen.getByText('aa/')).toBeTruthy();
    expect(screen.queryByText('aa')).toBeNull();
  });
});

// RFC-0020 — an artifact page carries a marker after its label, like the
// portal compass; a Markdown page does not.
describe('SidebarTree marking artifact pages', () => {
  const ARTIFACT = 'HTML artifact page';
  const artifact = (path: string): PageChildSegment => ({ ...page(path), contentType: 'artifact' });

  it('marks an artifact page row and leaves a Markdown page row plain', () => {
    serveLevels([[dir('/xxx/yyy/', 2)], [artifact('/xxx/yyy/art/'), { ...page('/xxx/yyy/md/'), contentType: 'markdown' }], []]);
    render(<SidebarTree path="/xxx/yyy/md" />);

    expect(screen.getByText('art').closest('a')?.querySelector(`[aria-label="${ARTIFACT}"]`)).not.toBeNull();
    expect(screen.getByText('md').closest('a')?.querySelector(`[aria-label="${ARTIFACT}"]`)).toBeNull();
  });

  it("marks a folder's own artifact page on its page row, not on the folder row that links to the listing", () => {
    serveLevels([[{ ...artifact('/xxx/yyy/aa/'), count: 1 }], [page('/xxx/yyy/aa/bb/')], []]);
    render(<SidebarTree path="/xxx/yyy/aa/bb" />);

    expect(screen.getByText('aa/').closest('a')?.querySelector(`[aria-label="${ARTIFACT}"]`)).toBeNull();
    expect(screen.getByText('aa').closest('a')?.querySelector(`[aria-label="${ARTIFACT}"]`)).not.toBeNull();
  });
});

describe('SidebarTree inside a date hierarchy', () => {
  // /s/2026/08/07/report → levels ['/s/2026/', '/s/2026/08/', '/s/2026/08/07/',
  // '/s/2026/08/07/report/'], with the month at index 1.
  const monthLevels = () => [
    [dir('/s/2026/08/', 3)],
    // The month, fetched two deep: every day AND the pages inside them.
    [dir('/s/2026/08/03/'), page('/s/2026/08/03/spec/'), dir('/s/2026/08/07/'), page('/s/2026/08/07/report/'), emptyDir('/s/2026/08/09/')],
    [page('/s/2026/08/07/report/')],
    [],
  ];

  it("opens a day the viewer is NOT on, from the month level's deeper rows", () => {
    serveLevels(monthLevels());
    render(<SidebarTree path="/s/2026/08/07/report" />);
    expect(screen.getByText('spec')).toBeTruthy();
  });

  it('renders the active day from its own level, not twice', () => {
    serveLevels(monthLevels());
    render(<SidebarTree path="/s/2026/08/07/report" />);
    // `report` reaches the tree from two sources — the month's deep rows and
    // the day's own level. Only the latter may draw it, or the current node
    // would appear twice with one copy unhighlighted.
    const rows = screen.getAllByText('report');
    expect(rows).toHaveLength(1);
    expect(rows[0].closest('a')?.getAttribute('aria-current')).toBe('page');
  });

  it('lists the own page of a day the viewer is NOT on, when that day is also a page', () => {
    const levels = monthLevels();
    levels[1][0] = { ...page('/s/2026/08/03/'), count: 1 };
    serveLevels(levels);
    render(<SidebarTree path="/s/2026/08/07/report" />);
    const link = screen.getByText('03').closest('a');
    expect(link?.getAttribute('href')).toBe('/s/2026/08/03');
    expect(link?.getAttribute('aria-current')).toBeNull();
  });

  it('leaves a day that holds no pages as a bare row', () => {
    serveLevels(monthLevels());
    render(<SidebarTree path="/s/2026/08/07/report" />);
    expect(screen.getByText('09/')).toBeTruthy();
  });

  it('asks for depth 2 at the month level and 1 everywhere else', () => {
    const { lastDepths } = serveLevels(monthLevels());
    render(<SidebarTree path="/s/2026/08/07/report" />);
    expect(lastDepths()).toEqual([1, 2, 1, 1]);
  });

  it('expands nothing extra at a year node — there is no month yet', () => {
    // /s/2026/ → levels ['/', '/s/', '/s/2026/'], no month anywhere.
    const { lastDepths } = serveLevels([[dir('/s/')], [dir('/s/2026/')], [dir('/s/2026/08/'), dir('/s/2026/09/')]]);
    render(<SidebarTree path="/s/2026/" />);
    expect(lastDepths()).toEqual([1, 1, 1]);
    expect(screen.getByText('08/')).toBeTruthy();
    // The months are listed, but nothing below them is.
    expect(screen.queryByText('03/')).toBeNull();
  });
});
