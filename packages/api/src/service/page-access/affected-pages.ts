import type { PageAccessAffectedGroup, PageAccessAffectedPages } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readViewer } from '../page-authorization-read';
import { isWithinSegment, nestedAnchors, scanRegion, segmentBase } from './anchor-resolver';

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
 * The Pages below `page` whose access follows its policy (R-2 with nested anchors left out, the Page itself and
 * creations not yet published excluded), and the outermost deeper anchors whose subtrees keep their own policy.
 * Only Pages the actor may read now are named; the rest are counted. The caller has already decided MANAGE.
 */
export async function readAffectedPages(crowi: Crowi, page: { _id: Types.ObjectId; path: string }, actorId: Types.ObjectId): Promise<PageAccessAffectedPages> {
  const viewer = await readViewer(crowi, actorId, 'read', { lifecycle: 'live' });
  const readable = async (ids: Types.ObjectId[]): Promise<Row[]> => {
    if (ids.length === 0) return [];
    return (await crowi
      .model('Page')
      .find({ $and: [viewer.readFilter, { _id: { $in: ids } }] })
      .select('_id path')
      .read('primary')
      .lean()
      .exec()) as unknown as Row[];
  };

  const anchors = await nestedAnchors(crowi, page.path, page._id);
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

  // Only the outermost: an anchor inside another nested anchor's subtree is already out of this Page's reach.
  const outermost = anchors.filter(
    (anchor) => !anchors.some((other) => segmentBase(other.path) !== segmentBase(anchor.path) && isWithinSegment(anchor.path, other.path)),
  );
  const ownPolicy = await readable(outermost.map((anchor) => anchor._id));

  return {
    affected: groupOf(affected, affectedTotal),
    ownPolicy: groupOf(ownPolicy, outermost.length),
    limit: AFFECTED_PAGES_LIMIT,
    truncated: after !== null,
  };
}
