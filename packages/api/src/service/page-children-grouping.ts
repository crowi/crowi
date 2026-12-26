import type { PageChildDescendantRow } from 'src/repository/page-repository';

export type PageChildrenDepth = 1 | 2;

/**
 * One folder or page under the requested path. `leaf` is the Page at exactly the node's path, `portal` the published
 * Page at the same path with a trailing slash, and `representative` the row its last-update time and updater come from
 * (null when none can be chosen). All three are the very row objects the repository returned.
 */
export type ChildSegmentGroup = Readonly<{
  segment: string;
  path: string;
  count: number;
  leaf: PageChildDescendantRow | null;
  portal: PageChildDescendantRow | null;
  representative: PageChildDescendantRow | null;
}>;

export const childPathPrefix = (path: string): string => (path.endsWith('/') ? path : `${path}/`);

/**
 * The stored `updatedAt` read as a time, exactly as the model read it: a stored value that is not a Date, null or
 * undefined throws, and an invalid Date is NaN. Nothing else may interpret a stored date.
 */
export const storedUpdatedTime = (stored: unknown): number => (stored as Date | null | undefined)?.getTime() ?? -Infinity;

/** The stored `lastUpdateUser` as an id: a falsy value is none, a string stays, anything else is stringified. Nothing else may interpret it. */
export const storedUpdaterId = (stored: unknown): string | null =>
  stored ? (typeof stored === 'string' ? stored : (stored as { toString(): string }).toString()) : null;

type Node = {
  segment: string;
  path: string;
  count: number;
  leaf: PageChildDescendantRow | null;
  portal: PageChildDescendantRow | null;
  latestOther: PageChildDescendantRow | null;
  children: Node[];
};

/**
 * Groups the Pages below `prefix` into nodes down to `depth`, as one flat depth-first list with siblings ordered by
 * `localeCompare`. A row counts toward every ancestor node within `depth`; the node's own leaf and published portal
 * are kept apart from its count. A node with no leaf, no published portal and no descendants (a draft portal alone) is
 * dropped.
 */
export const groupChildSegments = (prefix: string, depth: PageChildrenDepth, rows: readonly PageChildDescendantRow[]): readonly ChildSegmentGroup[] => {
  const roots: Node[] = [];
  const byPath = new Map<string, Node>();
  const nodeAt = (segments: string[]): Node => {
    const nodePath = `${prefix}${segments.join('/')}/`;
    let node = byPath.get(nodePath);
    if (!node) {
      node = { segment: segments[segments.length - 1], path: nodePath, count: 0, leaf: null, portal: null, latestOther: null, children: [] };
      byPath.set(nodePath, node);
      if (segments.length === 1) roots.push(node);
      else nodeAt(segments.slice(0, -1)).children.push(node);
    }
    return node;
  };
  // The row with the latest update time among a node's portal and deeper descendants; on a tie (or two missing times) the later row wins.
  const considerOther = (node: Node, row: PageChildDescendantRow): void => {
    const current = node.latestOther === null ? -Infinity : storedUpdatedTime(node.latestOther.storedUpdatedAt);
    const next = storedUpdatedTime(row.storedUpdatedAt);
    if (next >= current) node.latestOther = row;
  };

  for (const row of rows) {
    if (row.path === prefix) continue;
    const rest = row.path.slice(prefix.length);
    // An empty segment anywhere means a malformed `//` in a stored path: dropped whole rather than read as a page at the collapsed path.
    if (rest.startsWith('/') || rest.includes('//')) continue;
    const segments = rest.split('/').filter(Boolean);
    const isPortal = rest.endsWith('/');
    for (let level = 1; level <= Math.min(depth, segments.length); level++) {
      const node = nodeAt(segments.slice(0, level));
      if (level < segments.length) {
        node.count += 1;
        considerOther(node, row);
      } else if (isPortal) {
        // A draft portal is not a portal marker, but it still counts toward the node's latest update.
        node.portal = row.status !== 'draft' ? row : null;
        considerOther(node, row);
      } else {
        node.leaf = row;
      }
    }
  }

  const ordered: ChildSegmentGroup[] = [];
  const collect = (nodes: Node[]): void => {
    const visible = nodes.filter((node) => node.leaf !== null || node.portal !== null || node.count > 0).sort((a, b) => a.segment.localeCompare(b.segment));
    for (const node of visible) {
      ordered.push({
        segment: node.segment,
        path: node.path,
        count: node.count,
        leaf: node.leaf,
        portal: node.portal,
        representative: node.leaf ?? node.latestOther,
      });
      collect(node.children);
    }
  };
  collect(roots);
  return ordered;
};
