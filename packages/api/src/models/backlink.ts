import Crowi from 'src/crowi';
import { Types, Document, Model, Schema, model } from 'mongoose';
import Debug from 'debug';
import LinkDetector, { decodeLinkPath, stripFragmentAndQuery } from 'src/util/link-detector';
import { resolveRelativeHref } from '@crowi/api-contract';
import { isCanonicalPointerRow } from 'src/service/page-access/revision-reachability';
import type { PageViewer } from 'src/service/page-authorization-read';
import { PageDocument } from './page';
import type { UserDocument } from './user';

export interface BacklinkDocument extends Document {
  _id: Types.ObjectId;
  page: Types.ObjectId | any;
  fromPage: Types.ObjectId | any;
  fromRevision: Types.ObjectId | any;
  updatedAt: Date;
}

/** One backlink whose source Page the viewer may read, joined with the source Revision it was recorded from. */
export type ReadableBacklinkRow = {
  _id: Types.ObjectId;
  fromPage: { _id: Types.ObjectId; path: string };
  fromRevision: { _id: Types.ObjectId; author: UserDocument | null };
  updatedAt: Date;
};

export interface BacklinkModel extends Model<BacklinkDocument> {
  findByPageId(pageId: Types.ObjectId, fetchLimit: number, offset: number, viewer: PageViewer): Promise<ReadableBacklinkRow[]>;
  removeByPageId(pageId: Types.ObjectId): any;
  removeByPageIdForHardDelete(pageId: Types.ObjectId): Promise<{ deletedCount: number }>;
  removeBySavedPage(savedPage: any);
  createByParameters(parameters: any): Promise<BacklinkDocument>;
  createBySavedPage(savedPage: any): Promise<BacklinkDocument[]>;
  createByAllPages(): Promise<BacklinkDocument[][]>;
}

/**
 * Page paths of the links the renderer recorded on `revision.meta`, which the
 * body regexps cannot see.
 *
 * `rawSpaceLinks` (`renderer/core/raw-space-links.ts`) keeps each destination
 * verbatim, so an entry can carry a literal `+` or `%XX` alongside the raw
 * space; decode it exactly as the regex extraction does
 * (`stripFragmentAndQuery` then `decodeLinkPath`). `relativeLinks` resolve
 * against `pagePath`, the same way the page view resolves a click. A link that
 * cannot be decoded is dropped on its own, so it never takes down the rest.
 */
function decodeMetaLinkPaths(meta: { rawSpaceLinks?: string[]; relativeLinks?: string[] } | undefined, pagePath: string): string[] {
  const paths: string[] = [];
  for (const url of meta?.rawSpaceLinks ?? []) {
    const decoded = decodeLinkPath(stripFragmentAndQuery(url));
    if (decoded !== null) paths.push(decoded);
  }
  for (const url of meta?.relativeLinks ?? []) {
    const resolved = resolveRelativeHref(pagePath, url);
    if (resolved !== null) paths.push(resolved.path);
  }
  return paths;
}

export default (crowi: Crowi) => {
  const debug = Debug('crowi:models:backlink');
  const linkDetector = LinkDetector(crowi);

  const backlinkSchema = new Schema<BacklinkDocument, BacklinkModel>({
    page: { type: Schema.Types.ObjectId, ref: 'Page', index: true },
    fromPage: { type: Schema.Types.ObjectId, ref: 'Page' },
    fromRevision: { type: Schema.Types.ObjectId, ref: 'Revision' },
    updatedAt: { type: Date, default: Date.now, index: true },
  });

  // Backs `findByPageId`: the target's backlinks in their listing order, so the match and the sort run on the
  // index before any source Page is joined.
  backlinkSchema.index({ page: 1, updatedAt: -1, _id: -1 });
  // Backs the per-source scan that replaces one Page's outbound rows.
  backlinkSchema.index({ fromPage: 1, _id: 1 });

  /**
   * The backlinks of `pageId` whose source Page `viewer` may read, newest first (ties broken by id), with
   * `offset` and `fetchLimit` applied to the readable rows only. The source Page is joined under the viewer's
   * read filter and the source Revision must exist, both inside the database before paging, so a hidden or
   * dangling row never takes a slot a readable one should have had. Only the returned rows have their author
   * resolved.
   */
  /** The reachability rule as an aggregation expression over the `$$sourcePage` / `$$sourceRevision` / `$$sourceCurrent` variables. */
  const reachableFromSourceExpr = {
    $and: [
      { $eq: ['$page', '$$sourcePage'] },
      {
        $or: [
          { $eq: [{ $type: '$authorizationStage' }, 'missing'] },
          {
            $and: [
              { $in: ['$_id', [{ $ifNull: ['$$sourceRevision', null] }, { $ifNull: ['$$sourceCurrent', null] }]] },
              { $eq: [{ $type: '$authorizationStage.id' }, 'objectId'] },
              { $eq: ['$authorizationStage.pageId', '$$sourcePage'] },
              { $eq: [{ $type: '$authorizationStage.accessVectorDigest' }, 'string'] },
            ],
          },
        ],
      },
    ],
  };

  backlinkSchema.statics.findByPageId = async function (
    pageId: Types.ObjectId,
    fetchLimit: number,
    offset: number,
    viewer: PageViewer,
  ): Promise<ReadableBacklinkRow[]> {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const User = crowi.model('User');

    const rows: Array<Omit<ReadableBacklinkRow, 'fromRevision'> & { fromRevision: { _id: Types.ObjectId; author?: unknown } }> = await Backlink.aggregate([
      { $match: { page: new Types.ObjectId(pageId) } },
      { $sort: { updatedAt: -1, _id: -1 } },
      {
        $lookup: {
          from: Page.collection.name,
          localField: 'fromPage',
          foreignField: '_id',
          pipeline: [
            { $match: { $and: [viewer.readFilter, { $expr: { $eq: [{ $type: '$path' }, 'string'] } }] } },
            { $project: { _id: 1, path: 1, revision: 1, currentRevision: 1 } },
          ],
          as: 'fromPage',
        },
      },
      { $unwind: '$fromPage' },
      {
        // R-A, bound to the source Page as this same query read it: the recorded Revision must belong to that
        // Page and be reachable in that snapshot (committed, or the staged row that is its canonical pointer).
        $lookup: {
          from: Revision.collection.name,
          localField: 'fromRevision',
          foreignField: '_id',
          let: { sourcePage: '$fromPage._id', sourceRevision: '$fromPage.revision', sourceCurrent: '$fromPage.currentRevision' },
          pipeline: [{ $match: { $expr: reachableFromSourceExpr } }, { $project: { _id: 1, author: 1 } }],
          as: 'fromRevision',
        },
      },
      { $unwind: '$fromRevision' },
      { $project: { 'fromPage.revision': 0, 'fromPage.currentRevision': 0 } },
      { $skip: offset },
      { $limit: fetchLimit },
      { $project: { _id: 1, fromPage: 1, fromRevision: 1, updatedAt: 1 } },
    ]).exec();

    const authorIds = [
      ...new Set(
        rows
          .map((row) => row.fromRevision.author)
          .filter((id): id is Types.ObjectId => id instanceof Types.ObjectId)
          .map(String),
      ),
    ];
    const authors =
      authorIds.length > 0
        ? ((await User.find({ _id: { $in: authorIds } })
            .select({ username: 1, name: 1, image: 1, status: 1 })
            .exec()) as UserDocument[])
        : [];
    const authorById = new Map(authors.map((author) => [String(author._id), author]));

    return rows.map((row) => ({
      _id: row._id,
      fromPage: row.fromPage,
      fromRevision: {
        _id: row.fromRevision._id,
        author: row.fromRevision.author instanceof Types.ObjectId ? (authorById.get(String(row.fromRevision.author)) ?? null) : null,
      },
      updatedAt: row.updatedAt,
    }));
  };

  backlinkSchema.statics.removeByPageId = function (pageId) {
    // FIXME: removeByPageId is a bit confusable name. Should it removeByFromPageId ?
    return Backlink.deleteMany({ fromPage: pageId });
  };

  // Hard-delete-only cascade: removes both directions (the target Page's
  // inbound rows AND its own outbound rows as a source) in one deleteMany,
  // unlike `removeByPageId` above (outbound-only, keyed on `fromPage`). A
  // nullish pageId would make mongoose drop both `$or` branches to `{}`,
  // deleting the entire backlinks collection — guard against that first.
  backlinkSchema.statics.removeByPageIdForHardDelete = async function (pageId) {
    if (pageId == null) {
      throw new TypeError('Backlink.removeByPageIdForHardDelete requires a non-nullish pageId');
    }
    const result = await Backlink.deleteMany({ $or: [{ page: pageId }, { fromPage: pageId }] }).exec();
    return { deletedCount: result.deletedCount ?? 0 };
  };

  backlinkSchema.statics.removeBySavedPage = async function (savedPage) {
    const conditions = {
      fromPage: savedPage._id,
    };

    await Backlink.deleteMany(conditions);
  };

  backlinkSchema.statics.createByParameters = async function (parameters) {
    const data = {
      page: parameters.page,
      fromPage: parameters.fromPage,
      fromRevision: parameters.fromRevision,
      updatedAt: Date.now(),
    };
    return Backlink.create(data);
  };

  /**
   * Resolve a batch of `{ paths, objectIds }` link references to the existing
   * Page IDs they point to, in **two** Mongo round-trips total (one $in per
   * field) regardless of how many links the page contains.
   *
   * The old per-link `Page.isExistByPath` / `Page.isExistById` loop did
   * 2K round-trips for K links — measurable latency on link-heavy pages.
   */
  const convertLinksToPageIds = async (page, { paths, objectIds }) => {
    const Page = crowi.model('Page');

    const [byPath, byId] = await Promise.all([
      paths.length > 0 ? Page.find({ path: { $in: paths } }).select('_id') : Promise.resolve([]),
      objectIds.length > 0 ? Page.find({ _id: { $in: objectIds } }).select('_id') : Promise.resolve([]),
    ]);

    const ownId = page._id.toString();
    const seen = new Set<string>();
    const ids: Types.ObjectId[] = [];

    for (const doc of [...byPath, ...byId]) {
      const idStr = doc._id.toString();
      if (idStr === ownId || seen.has(idStr)) continue;
      seen.add(idStr);
      ids.push(doc._id);
    }

    return ids;
  };

  backlinkSchema.statics.createBySavedPage = async function (savedPage) {
    if (!(savedPage.revision && savedPage.revision.body)) {
      throw new Error('no revision/body in savedPage');
    }

    // RFC-0020 §1 — artifact HTML must never reach `linkDetector.search`.
    // The saved Revision's own kind decides (missing = legacy Markdown);
    // an artifact save just clears whatever fromPage backlinks existed
    // (e.g. from a prior Markdown revision at this page) rather than
    // creating new ones.
    if (savedPage.revision.contentType === 'artifact') {
      await Backlink.removeBySavedPage(savedPage);
      return [];
    }

    const body = savedPage.revision.body;

    // Extract-before-delete: run `linkDetector.search` / `convertLinksToPageIds`
    // (which can throw on malformed input, e.g. a stray `/a%`) before
    // touching any existing Backlink docs. Previously `removeBySavedPage`
    // ran first, so a single malformed link would wipe out this page's
    // backlinks with nothing to replace them — the caller
    // (events/page.ts's registerBacklinks) only logs the exception, it
    // doesn't restore what was deleted. This guarantees exactly one thing:
    // a throw here leaves pre-existing Backlink docs untouched. It does
    // NOT make the delete+insert pair itself atomic — an `insertMany`
    // failure after a successful `removeBySavedPage`, or a concurrent save
    // racing this one, can still leave stale/missing backlinks (pre-existing,
    // out of scope — see spec's non-goals).
    const links = linkDetector.search(body);
    // Merge in the links recorded on `revision.meta`. Runs before
    // `removeBySavedPage` too, same extract-before-delete guarantee.
    //
    // One asymmetry worth knowing before trusting "behaviour unchanged":
    // this does NOT always run against a freshly built revision. A body save
    // does, so `meta` is always present there. Other emitters of `update`
    // (rename among them) re-run it against the page's existing revision,
    // which may carry no `meta` — so a re-registration can lose those
    // backlinks until the body is next saved.
    const paths = Array.from(new Set([...links.paths, ...decodeMetaLinkPaths(savedPage.revision.meta, savedPage.path)]));
    const ids = await convertLinksToPageIds(savedPage, { paths, objectIds: links.objectIds });

    await Backlink.removeBySavedPage(savedPage);

    if (ids.length === 0) {
      debug('No backlinks to save');
      return [];
    }

    // Single batched write instead of N×Backlink.create()
    const now = new Date();
    const backlinks = await Backlink.insertMany(
      ids.map((id) => ({
        page: id,
        fromPage: savedPage._id,
        fromRevision: savedPage.revision._id,
        updatedAt: now,
      })),
    );

    debug('All backlinks saved (%d)', backlinks.length);
    return backlinks;
  };

  // Rebuilds from the same candidates a save uses: the body regexps plus the
  // links recorded on `revision.meta` (`rawSpaceLinks` / `relativeLinks`). A
  // revision written before those fields existed contributes only what the
  // regexps match.
  backlinkSchema.statics.createByAllPages = async function () {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');

    // `Page.createPage` persists the Page before creating its Revision and has
    // no compensating delete, so a Page whose `revision` was never set survives
    // indefinitely. Excluding those here keeps them out of the lookup below —
    // they carry no body, so they can contribute no links either way.
    const pages = await Page.find({ revision: { $exists: true, $ne: null } })
      .select('_id revision path')
      .read('primary');
    const latestRevisionIds = pages.map(({ revision }) => revision);

    // RFC-0020 §1 — exclude artifact Revisions from full-rebuild candidacy:
    // artifact HTML must never be matched against the link regexes or
    // handed to `linkDetector.search` below. Missing kind (legacy) stays
    // eligible.
    const candidates = await Revision.find({ _id: { $in: latestRevisionIds }, contentType: { $ne: 'artifact' } })
      .and({
        $or: [
          { body: linkDetector.getLinkRegexp() },
          { body: linkDetector.getPathRegexps()[0] },
          { body: linkDetector.getPathRegexps()[1] },
          { 'meta.relativeLinks.0': { $exists: true } },
          { 'meta.rawSpaceLinks.0': { $exists: true } },
        ],
      } as any)
      .read('primary');
    // R-B: only the Revision a Page's own pointer leads to is rebuilt from, never one naming another Page; a staged one only when its stage names that Page.
    const revisions = candidates.filter((revision) => {
      const owner = pages.find(({ revision: pointer }) => pointer?.toString() === revision._id.toString());
      const raw = revision.toObject({ depopulate: true }) as { _id: Types.ObjectId; page?: unknown; authorizationStage?: unknown };
      return owner !== undefined && isCanonicalPointerRow(raw, owner._id);
    });

    // Resolve every link BEFORE discarding the existing rows. This is a full
    // drop-and-rebuild, so anything that throws between the delete and the
    // inserts leaves the instance with no backlinks at all and no way back —
    // this command IS the documented recovery path, so a failed run must not
    // end worse than it started.
    const prepared = await Promise.all(
      revisions.map(async ({ _id: revisionId, body, meta }) => {
        const page = pages.find(({ revision }) => revision?.toString() === revisionId.toString()) as PageDocument | undefined;
        if (!page) return null;

        const links = linkDetector.search(body);
        const paths = Array.from(new Set([...links.paths, ...decodeMetaLinkPaths(meta, page.path)]));
        return { pageId: page._id, revisionId, ids: await convertLinksToPageIds(page, { paths, objectIds: links.objectIds }) };
      }),
    );

    await Backlink.deleteMany({});

    const now = new Date();
    return Promise.all(
      prepared.map(async (entry) => {
        if (entry === null || entry.ids.length === 0) return [];

        const backlinks = await Backlink.insertMany(
          entry.ids.map((id) => ({
            page: id,
            fromPage: entry.pageId,
            fromRevision: entry.revisionId,
            updatedAt: now,
          })),
        );

        debug('All backlinks saved (%d)', backlinks.length);
        return backlinks;
      }),
    );
  };

  const Backlink = model<BacklinkDocument, BacklinkModel>('BackLink', backlinkSchema);

  return Backlink;
};
