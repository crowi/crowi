import type { PageAccessAffectedGroup, PageAccessAffectedPages } from '@crowi/api-contract';
import type { QueryFilter, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import type { PageDocument } from 'src/models/page';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { readViewer } from '../page-authorization-read';
import { anchorCovers, nestedAnchors, readOwnAnchorPolicy, scanRegion } from './anchor-resolver';

export const AFFECTED_PAGES_LIMIT = 50;
const SCAN_BATCH = 100;
/** The region is scanned at most this many batches deep; past it the counts are lower bounds and `truncated` says so. */
const MAX_SCAN_BATCHES = 50;

type Row = { _id: Types.ObjectId; path: string };

const byPath = (a: Row, b: Row): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

const groupOf = (readable: Row[], total: number): PageAccessAffectedGroup => ({
  pages: [...readable]
    .sort(byPath)
    .slice(0, AFFECTED_PAGES_LIMIT)
    .map((row) => ({ pageId: objectIdHex(row._id), path: row.path })),
  total,
  hiddenCount: total - readable.length,
});

/**
 * The Pages whose access follows `page`'s policy, and the outermost deeper anchors whose subtrees keep their own
 * policy. For an anchor these are the Pages whose stored pointer names its policy, which is what reads enforce, even
 * where a pointer disagrees with the path. For a Page that inherits they are the Pages an install would re-point: its
 * region (R-2 with nested anchors left out). The Page itself and creations not yet published are excluded. Only Pages
 * the actor may read now are named; the rest are counted. The caller has already decided MANAGE.
 */
export async function readAffectedPages(
  crowi: Crowi,
  page: { _id: Types.ObjectId; path: string; effectiveAccessPolicyId: Types.ObjectId | null },
  actorId: Types.ObjectId,
): Promise<PageAccessAffectedPages> {
  const viewer = await readViewer(crowi, actorId, 'read', { lifecycle: 'live' });
  const Page = crowi.model('Page');
  const readable = async (ids: Types.ObjectId[]): Promise<Row[]> => {
    if (ids.length === 0) return [];
    return (await Page.find({ $and: [viewer.readFilter, { _id: { $in: ids } }] })
      .select('_id path')
      .read('primary')
      .lean()
      .exec()) as unknown as Row[];
  };

  const anchors = await nestedAnchors(crowi, page.path, page._id);
  // Only the outermost: an anchor inside another nested anchor's subtree is already out of this Page's reach.
  const anchorPaths = new Set([page.path, ...anchors.map((anchor) => anchor.path)]);
  const outermost = anchors.filter((anchor) => !anchors.some((other) => anchorCovers(anchor.path, other.path, anchorPaths)));
  const ownPolicy = groupOf(await readable(outermost.map((anchor) => anchor._id)), outermost.length);

  const own = await readOwnAnchorPolicy(crowi, page);
  if (own) {
    const following: QueryFilter<PageDocument> = {
      effectiveAccessPolicyId: own._id,
      _id: { $ne: page._id },
      redirectTo: null,
      status: { $ne: STATUS_DELETED },
      'creationReceipt.state': { $ne: 'prepared' },
    };
    const named: QueryFilter<PageDocument> = { $and: [viewer.readFilter, following] };
    const [total, readableTotal, rows] = await Promise.all([
      Page.countDocuments(following).read('primary').exec(),
      Page.countDocuments(named).read('primary').exec(),
      Page.find(named).select('_id path').sort({ path: 1 }).limit(AFFECTED_PAGES_LIMIT).read('primary').lean().exec() as unknown as Promise<Row[]>,
    ]);
    return {
      affected: { pages: rows.map((row) => ({ pageId: objectIdHex(row._id), path: row.path })), total, hiddenCount: total - readableTotal },
      ownPolicy,
      limit: AFFECTED_PAGES_LIMIT,
      truncated: false,
    };
  }

  const affected: Row[] = [];
  let affectedTotal = 0;
  let after: Types.ObjectId | null = null;
  let batches = 0;
  do {
    const scan = await scanRegion(crowi, {
      rootPath: page.path,
      rootPageId: page._id,
      excludeNestedAnchors: true,
      nestedAnchors: anchors,
      after,
      limit: SCAN_BATCH,
    });
    const ids = scan.members.filter((member) => member.kind === 'page' && !member._id.equals(page._id)).map((member) => member._id);
    affectedTotal += ids.length;
    affected.push(...(await readable(ids)));
    after = scan.next;
    batches += 1;
  } while (after !== null && batches < MAX_SCAN_BATCHES);

  return {
    affected: groupOf(affected, affectedTotal),
    ownPolicy,
    limit: AFFECTED_PAGES_LIMIT,
    truncated: after !== null,
  };
}
