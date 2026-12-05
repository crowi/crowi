import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { guarded } from 'src/models/authorization-model-support';

/**
 * The body kind of the Revisions a Page points at (`revision` and `currentRevision`), read from the primary.
 *
 * The Page's `contentType` hint is not trusted alone: an artifact Revision behind a Markdown hint still keeps the
 * Page out of collab. A pointer whose Revision is missing, or one holding a kind that is neither `markdown` nor
 * `artifact`, is `invalid` — collab fails closed on it and an administrator repairs it. A Revision without a
 * `contentType` field is legacy Markdown; a Page with no pointer is Markdown.
 */
export type PointedBodyKind = 'markdown' | 'artifact' | 'invalid';

export async function readPointedBodyKind(crowi: Crowi, pointers: readonly (Types.ObjectId | null)[]): Promise<PointedBodyKind> {
  const ids = [...new Map(pointers.filter((id): id is Types.ObjectId => id instanceof Types.ObjectId).map((id) => [id.toHexString(), id])).values()];
  if (ids.length === 0) return 'markdown';
  const rows = (await guarded('collab', () =>
    crowi
      .model('Revision')
      .collection.find({ _id: { $in: ids } }, { projection: { _id: 1, contentType: 1 }, readPreference: 'primary' })
      .toArray(),
  )) as Array<{ _id: Types.ObjectId; contentType?: unknown }>;
  const byId = new Map(rows.map((row) => [String(row._id), row]));
  let invalid = false;
  for (const id of ids) {
    const row = byId.get(id.toHexString());
    if (!row) {
      invalid = true;
      continue;
    }
    if (row.contentType === 'artifact') return 'artifact';
    if (row.contentType !== undefined && row.contentType !== 'markdown') invalid = true;
  }
  return invalid ? 'invalid' : 'markdown';
}

/** The kind behind one Page's own pointers, read from the primary; `null` when the Page is gone. */
export async function readPageBodyKind(crowi: Crowi, pageId: Types.ObjectId): Promise<PointedBodyKind | null> {
  const page = (await guarded('collab', () =>
    crowi.model('Page').collection.findOne({ _id: pageId }, { projection: { _id: 1, revision: 1, currentRevision: 1 }, readPreference: 'primary' }),
  )) as { revision?: unknown; currentRevision?: unknown } | null;
  if (!page) return null;
  const pointerOf = (value: unknown): Types.ObjectId | null => (value instanceof Types.ObjectId ? value : null);
  return readPointedBodyKind(crowi, [pointerOf(page.revision), pointerOf(page.currentRevision)]);
}
