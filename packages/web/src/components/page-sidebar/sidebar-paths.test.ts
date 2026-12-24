// @vitest-environment node
import type { PageChildSegment } from '@crowi/api-contract';
import { describe, expect, it } from 'vitest';
import { dateMonthPath, deepChildRowsOf, pageSidebarLayout, resolveSidebarSelfLinks } from './sidebar-paths';

describe('pageSidebarLayout', () => {
  // The defining invariant of the unified tree (feature-update-pages-list-ux
  // §2): a content path and its trailing-slash twin describe the same node,
  // so they must produce a deep-equal layout. Every other case below relies
  // on this, so it is asserted explicitly across the representative shapes.
  describe('/x ≡ /x/ identity', () => {
    it.each([
      '/crowi/project/hoge/xxx/yyy',
      '/crowi/rfc/0002-renderer',
      '/crowi/foo',
      '/foo',
      '/user/alice',
      '/user/alice/diary/2026/05/23',
    ])('pageSidebarLayout(%s) === pageSidebarLayout(%s + "/")', (path) => {
      expect(pageSidebarLayout(path)).toEqual(pageSidebarLayout(`${path}/`));
    });
  });

  describe('content / portal node (now identical)', () => {
    it("expands the current node's OWN children at the deepest level, rooted at /space/group/", () => {
      // The current node `yyy` now opens its own children (the deepest
      // levelPath is `.../yyy/`), so a content page no longer collapses its
      // subtree. The trailing-slash twin produces the same layout.
      const expected = {
        levelPaths: ['/crowi/project/', '/crowi/project/hoge/', '/crowi/project/hoge/xxx/', '/crowi/project/hoge/xxx/yyy/'],
        activeSegments: ['hoge', 'xxx', 'yyy', null],
        currentSegment: 'yyy',
        currentLevelIndex: 2,
        upPath: '/crowi/project/',
        userHome: null,
      };
      expect(pageSidebarLayout('/crowi/project/hoge/xxx/yyy')).toEqual(expected);
      expect(pageSidebarLayout('/crowi/project/hoge/xxx/yyy/')).toEqual(expected);
    });

    it('shows the parent folder as a node for a shallow node and expands its children', () => {
      // /crowi/rfc/0002 surfaces `rfc/` as a node, then opens `0002-renderer/`
      // (its own children) at the deepest level. The ⤴ links to the display
      // root `/crowi/`.
      expect(pageSidebarLayout('/crowi/rfc/0002-renderer')).toEqual({
        levelPaths: ['/crowi/', '/crowi/rfc/', '/crowi/rfc/0002-renderer/'],
        activeSegments: ['rfc', '0002-renderer', null],
        currentSegment: '0002-renderer',
        currentLevelIndex: 1,
        upPath: '/crowi/',
        userHome: null,
      });
    });

    it('shows the containing space as a node for a 2-segment node', () => {
      expect(pageSidebarLayout('/crowi/foo')).toEqual({
        levelPaths: ['/', '/crowi/', '/crowi/foo/'],
        activeSegments: ['crowi', 'foo', null],
        currentSegment: 'foo',
        currentLevelIndex: 1,
        upPath: null,
        userHome: null,
      });
    });

    it('has no ⤴ for a node directly under the top page (and expands its children)', () => {
      expect(pageSidebarLayout('/foo')).toEqual({
        levelPaths: ['/', '/foo/'],
        activeSegments: ['foo', null],
        currentSegment: 'foo',
        currentLevelIndex: 0,
        upPath: null,
        userHome: null,
      });
    });

    it('a portal page sits at the same node as its content twin', () => {
      // /a/b/c/ (portal) and /a/b/c (page) share the same ancestry, the same
      // current node `c`, and now the same deepest level (c's own children).
      // Rooting is one level above the parent that lists `c` (`/a/b/`),
      // bounded by ROOT_DEPTH, so the display root is `/a/`.
      const portal = pageSidebarLayout('/a/b/c/');
      expect(portal.levelPaths).toEqual(['/a/', '/a/b/', '/a/b/c/']);
      expect(portal.activeSegments).toEqual(['b', 'c', null]);
      expect(portal.currentSegment).toBe('c');
      expect(portal.currentLevelIndex).toBe(1);
      expect(portal.upPath).toBe('/a/');
      // And its content twin is deep-equal.
      expect(pageSidebarLayout('/a/b/c')).toEqual(portal);
    });

    it('lists top-level segments for the top page with no highlight or ⤴', () => {
      expect(pageSidebarLayout('/')).toEqual({
        levelPaths: ['/'],
        activeSegments: [null],
        currentSegment: '',
        currentLevelIndex: -1,
        upPath: null,
        userHome: null,
      });
    });
  });

  describe('user space', () => {
    it('tops a deep user page with the user home (no ⤴), roots at /user/{username}/, and expands the leaf', () => {
      expect(pageSidebarLayout('/user/alice/diary/2026/05/23')).toEqual({
        levelPaths: ['/user/alice/', '/user/alice/diary/', '/user/alice/diary/2026/', '/user/alice/diary/2026/05/', '/user/alice/diary/2026/05/23/'],
        activeSegments: ['diary', '2026', '05', '23', null],
        currentSegment: '23',
        currentLevelIndex: 3,
        upPath: null,
        userHome: 'alice',
      });
    });

    it('roots a user home page at its own namespace (lists sub-pages, no ⤴)', () => {
      // /user/alice (the home content page) and /user/alice/ both root at
      // /user/alice/ so the sidebar lists the user's sub-pages.
      expect(pageSidebarLayout('/user/alice')).toEqual({
        levelPaths: ['/user/alice/'],
        activeSegments: [null],
        currentSegment: 'alice',
        currentLevelIndex: -1,
        upPath: null,
        userHome: 'alice',
      });
      expect(pageSidebarLayout('/user/alice/').levelPaths).toEqual(['/user/alice/']);
      expect(pageSidebarLayout('/user/alice/').userHome).toBe('alice');
    });

    it('renders no tree for the member directory itself', () => {
      expect(pageSidebarLayout('/user/')).toEqual({
        levelPaths: [],
        activeSegments: [],
        currentSegment: '',
        currentLevelIndex: -1,
        upPath: null,
        userHome: null,
      });
    });
  });
});

describe('resolveSidebarSelfLinks', () => {
  const seg = (path: string, over: Partial<PageChildSegment> = {}): PageChildSegment => ({
    segment: path.replace(/\/$/, '').split('/').pop() as string,
    path,
    isPage: false,
    hasPortal: false,
    count: 0,
    pageAccess: null,
    portalAccess: null,
    ...over,
  });

  // /a/b/c → levels aligned with ['/a/', '/a/b/', '/a/b/c/']; the current
  // node `c` is listed at level 1 (children of /a/b/).
  const layout = pageSidebarLayout('/a/b/c');

  it("surfaces the current node's content page at the top of its own listing when it is a page WITH children", () => {
    const levels: PageChildSegment[][] = [[seg('/a/b/', { count: 1 })], [seg('/a/b/c/', { isPage: true, count: 3 })], []];
    // On the content page itself → the self-link is the current node.
    expect(resolveSidebarSelfLinks(layout, levels, '/a/b/c')).toEqual([null, null, { contentPath: '/a/b/c', label: 'c', isCurrent: true, isArtifact: false }]);
    // On the portal listing → same link, but the folder node stays current.
    expect(resolveSidebarSelfLinks(layout, levels, '/a/b/c/')).toEqual([
      null,
      null,
      { contentPath: '/a/b/c', label: 'c', isCurrent: false, isArtifact: false },
    ]);
  });

  it('marks the self-link when the page saved at the folder is an artifact', () => {
    const levels: PageChildSegment[][] = [[seg('/a/b/', { count: 1 })], [seg('/a/b/c/', { isPage: true, contentType: 'artifact', count: 3 })], []];
    expect(resolveSidebarSelfLinks(layout, levels, '/a/b/c')[2]?.isArtifact).toBe(true);
  });

  it('surfaces an opened ANCESTOR folder that is also a page, never as the current node', () => {
    // /xxx/yyy/aa/bb → levels ['/xxx/yyy/', '/xxx/yyy/aa/', '/xxx/yyy/aa/bb/'].
    // `aa` is rendered as the folder `aa/` holding `bb`, so its content page
    // at `/xxx/yyy/aa` would otherwise vanish from the tree while `bb` is open.
    const deep = pageSidebarLayout('/xxx/yyy/aa/bb');
    const levels: PageChildSegment[][] = [
      [seg('/xxx/yyy/aa/', { isPage: true, count: 1 }), seg('/xxx/yyy/zz/', { isPage: true })],
      [seg('/xxx/yyy/aa/bb/', { isPage: true })],
      [],
    ];
    expect(resolveSidebarSelfLinks(deep, levels, '/xxx/yyy/aa/bb')).toEqual([
      null,
      { contentPath: '/xxx/yyy/aa', label: 'aa', isCurrent: false, isArtifact: false },
      null,
    ]);
  });

  it('surfaces nothing for a folder-page that is NOT on the open branch', () => {
    // On a sibling (`zz`), `aa/` stays a collapsed folder row.
    const sibling = pageSidebarLayout('/xxx/yyy/zz');
    const levels: PageChildSegment[][] = [
      [seg('/xxx/yyy/', { count: 3 })],
      [seg('/xxx/yyy/aa/', { isPage: true, count: 1 }), seg('/xxx/yyy/zz/', { isPage: true })],
      [],
    ];
    expect(resolveSidebarSelfLinks(sibling, levels, '/xxx/yyy/zz')).toEqual([null, null, null]);
  });

  it('surfaces nothing for a pure directory (no content page at the node)', () => {
    const levels: PageChildSegment[][] = [[seg('/a/b/', { count: 1 })], [seg('/a/b/c/', { count: 3 })], []];
    expect(resolveSidebarSelfLinks(layout, levels, '/a/b/c')).toEqual([null, null, null]);
  });

  it('surfaces nothing for a childless leaf page (the node already links to /a/b/c)', () => {
    const levels: PageChildSegment[][] = [[seg('/a/b/', { count: 1 })], [seg('/a/b/c/', { isPage: true })], []];
    expect(resolveSidebarSelfLinks(layout, levels, '/a/b/c')).toEqual([null, null, null]);
  });

  it('surfaces nothing at the (un-rendered) root, which the ⤴ / user home stands for', () => {
    expect(resolveSidebarSelfLinks(pageSidebarLayout('/'), [[]], '/')).toEqual([null]);
  });
});

describe('dateMonthPath', () => {
  it('returns the month portal for a path inside a date hierarchy', () => {
    expect(dateMonthPath('/almoha/specs/2026/08/07/AIレポート実験基盤')).toBe('/almoha/specs/2026/08/');
    expect(dateMonthPath('/almoha/specs/2026/08/07/')).toBe('/almoha/specs/2026/08/');
    expect(dateMonthPath('/almoha/specs/2026/08')).toBe('/almoha/specs/2026/08/');
    expect(dateMonthPath('/user/alice/diary/2026/05/23')).toBe('/user/alice/diary/2026/05/');
  });

  it('returns null at the year level — there is no month to expand yet', () => {
    expect(dateMonthPath('/almoha/specs/2026')).toBeNull();
    expect(dateMonthPath('/almoha/specs/2026/')).toBeNull();
  });

  it('returns null for a path with no date run', () => {
    expect(dateMonthPath('/crowi/rfc/0002-renderer')).toBeNull();
    expect(dateMonthPath('/crowi/project/hoge/xxx/yyy')).toBeNull();
    expect(dateMonthPath('/')).toBeNull();
  });

  it('anchors on the FIRST numeric run, so a deeper numeric page cannot move the month', () => {
    // `12` here is a page under the day, not a second date hierarchy.
    expect(dateMonthPath('/log/2026/08/07/12')).toBe('/log/2026/08/');
  });

  it('skips a lone numeric segment and finds the real date run behind it', () => {
    // A numerically-named space/notebook is not a date hierarchy on its own —
    // it takes two adjacent numeric segments to make a year and a month.
    expect(dateMonthPath('/123/project/2026/08/07/note')).toBe('/123/project/2026/08/');
    expect(dateMonthPath('/2026/notes/2027/05/01/x')).toBe('/2026/notes/2027/05/');
  });

  it('is identical for a path and its trailing-slash twin', () => {
    for (const p of ['/almoha/specs/2026/08/07/AIレポート', '/almoha/specs/2026/08', '/almoha/specs/2026', '/crowi/rfc/0002-renderer']) {
      expect(dateMonthPath(p)).toBe(dateMonthPath(`${p}/`));
    }
  });
});

describe('deepChildRowsOf', () => {
  const row = (path: string): PageChildSegment => ({
    segment: path.replace(/\/$/, '').split('/').pop() as string,
    path,
    isPage: true,
    hasPortal: false,
    pageAccess: null,
    portalAccess: null,
    count: 0,
  });

  // A depth=2 fetch of `/s/2026/08/`: the day directories AND the pages under them.
  const rows = [row('/s/2026/08/03/'), row('/s/2026/08/03/仕様メモ/'), row('/s/2026/08/07/'), row('/s/2026/08/07/AIレポート/'), row('/s/2026/08/09/')];

  it('returns only the direct children of the given parent', () => {
    expect(deepChildRowsOf(rows, '/s/2026/08/03/').map((r) => r.segment)).toEqual(['仕様メモ']);
    expect(deepChildRowsOf(rows, '/s/2026/08/07/').map((r) => r.segment)).toEqual(['AIレポート']);
  });

  it('returns an empty list for a day with no pages', () => {
    expect(deepChildRowsOf(rows, '/s/2026/08/09/')).toEqual([]);
  });

  it('does not treat grandchildren as children of the fetch root', () => {
    expect(deepChildRowsOf(rows, '/s/2026/08/').map((r) => r.segment)).toEqual(['03', '07', '09']);
  });
});
