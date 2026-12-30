import Crowi from 'src/crowi';
import { Types, Document, Model, Schema, model } from 'mongoose';
import Debug from 'debug';
import LinkDetector, { decodeMetaLinkPaths } from 'src/util/link-detector';
import { isCanonicalPointerRow } from 'src/service/page-access/revision-reachability';
import { listReadableBacklinks } from 'src/repository/mongoose/backlink-repository';
import type { PageViewer } from 'src/service/page-authorization-read';
import { BacklinkRebuildError, type BacklinkRebuildOptions, type BacklinkRebuildSummary } from 'src/util/rebuild-backlink';
import { chunked } from './page-list-read-filter';
import type { RevisionDocument } from './revision';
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
  computeBacklinkTargets(source: BacklinkSource): Promise<Types.ObjectId[]>;
  replaceSourceBacklinks(
    sourceId: Types.ObjectId,
    revisionId: Types.ObjectId | null,
    targets: readonly Types.ObjectId[],
  ): Promise<{ rows: BacklinkDocument[]; written: number }>;
  rebuildAllPages(options: BacklinkRebuildOptions, onPageRows?: (rows: BacklinkDocument[]) => void): Promise<BacklinkRebuildSummary>;
}

/** A source Page and the Revision its links are extracted from. */
export type BacklinkSource = {
  _id: Types.ObjectId;
  path: string;
  revision: { _id: Types.ObjectId; body: string; meta?: RevisionDocument['meta']; contentType?: RevisionDocument['contentType'] };
};

const PAGE_BATCH = 100;
const ROW_BATCH = 200;
// Budget for what replacing one source holds in memory: its old row ids plus its desired targets.
const MAX_SOURCE_ENTRIES = 100_000;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const ENTRY_BYTES = 128;

/** Runs one database step of a replacement, so a caller can name a failure as a read or a write. */
type BacklinkIo = <T>(kind: 'read' | 'write', run: () => PromiseLike<T>) => Promise<T>;

const rawIo: BacklinkIo = async (_kind, run) => run();

const rebuildIo =
  (pageId: string | null): BacklinkIo =>
  async (kind, run) => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof BacklinkRebuildError) throw err;
      throw new BacklinkRebuildError(kind === 'read' ? 'backlink-read-failed' : 'backlink-write-failed', pageId);
    }
  };

/** The fields of a source Page a rebuild of its rows depends on. */
type SourceState = { _id: Types.ObjectId; path: string; revision?: Types.ObjectId | null; redirectTo?: unknown };

const SOURCE_PROJECTION = '_id path revision redirectTo';

const isSameSource = (a: SourceState, b: SourceState): boolean =>
  a.path === b.path && String(a.revision ?? '') === String(b.revision ?? '') && String(a.redirectTo ?? '') === String(b.redirectTo ?? '');

export default (crowi: Crowi) => {
  const debug = Debug('crowi:models:backlink');
  const linkDetector = LinkDetector(crowi);

  const backlinkSchema = new Schema<BacklinkDocument, BacklinkModel>({
    page: { type: Schema.Types.ObjectId, ref: 'Page', index: true },
    fromPage: { type: Schema.Types.ObjectId, ref: 'Page' },
    fromRevision: { type: Schema.Types.ObjectId, ref: 'Revision' },
    updatedAt: { type: Date, default: Date.now, index: true },
  });

  // Backs the backlink repository's list read: the target's backlinks in their listing order, so the match and the sort run on the
  // index before any source Page is joined.
  backlinkSchema.index({ page: 1, updatedAt: -1, _id: -1 });
  // Backs the per-source scan that replaces one Page's outbound rows.
  backlinkSchema.index({ fromPage: 1, _id: 1 });

  // Kept for plugin-facing callers of the core model; the core list route goes through the backlink repository.
  backlinkSchema.statics.findByPageId = function (
    pageId: Types.ObjectId,
    fetchLimit: number,
    offset: number,
    viewer: PageViewer,
  ): Promise<ReadableBacklinkRow[]> {
    return listReadableBacklinks(Backlink, crowi.model('Page'), crowi.model('Revision'), crowi.model('User'), pageId, viewer.readFilter, {
      offset,
      fetchLimit,
    });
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
   * The Pages one source links to: the body regexps plus the links recorded on `revision.meta`, resolved with `$in` batches
   * so the round-trips grow with the number of batches, not links. Self-links, duplicates and missing targets are dropped.
   */
  backlinkSchema.statics.computeBacklinkTargets = async function (source: BacklinkSource) {
    // RFC-0020 §1 — artifact HTML must never reach `linkDetector.search`. Missing kind = legacy Markdown.
    if (source.revision.contentType === 'artifact') return [];

    const Page = crowi.model('Page');
    const links = linkDetector.search(source.revision.body);
    // A save that keeps the existing revision (rename among them) may find no `meta` on it, so those links only return once
    // the body is saved again.
    const paths: string[] = Array.from(new Set([...links.paths, ...decodeMetaLinkPaths(source.revision.meta, source.path)]));
    const objectIds: string[] = Array.from(new Set(links.objectIds));

    const ownId = source._id.toString();
    const seen = new Set<string>();
    const targets: Types.ObjectId[] = [];
    const filters = [
      ...chunked(paths, ROW_BATCH).map((batch) => ({ path: { $in: batch } })),
      ...chunked(objectIds, ROW_BATCH).map((batch) => ({ _id: { $in: batch } })),
    ];
    for (const filter of filters) {
      for (const doc of await Page.find(filter).select('_id').read('primary')) {
        const id = doc._id.toString();
        if (id === ownId || seen.has(id)) continue;
        seen.add(id);
        targets.push(doc._id);
      }
    }
    return targets;
  };

  /** Read the source's current rows and split them into the ones to keep and the ones to delete. Changes nothing. */
  const planReplacement = async (sourceId: Types.ObjectId, revisionId: Types.ObjectId | null, targets: readonly Types.ObjectId[], io: BacklinkIo) => {
    let entries = 0;
    let bytes = 0;
    const charge = (id: string) => {
      entries += 1;
      bytes += ENTRY_BYTES * 2 + Buffer.byteLength(id) * 2;
      if (entries > MAX_SOURCE_ENTRIES || bytes > MAX_SOURCE_BYTES) throw new BacklinkRebuildError('backlink-limit', sourceId.toString());
    };

    const desired = new Map<string, Types.ObjectId>();
    for (const target of targets) {
      const key = target.toString();
      if (desired.has(key)) continue;
      charge(key);
      desired.set(key, target);
    }

    const kept = new Map<string, Types.ObjectId>();
    const stale: Types.ObjectId[] = [];
    await io('read', async () => {
      const rows = Backlink.find({ fromPage: sourceId })
        .sort({ _id: 1 })
        .select('_id page fromRevision')
        .read('primary')
        .lean()
        .cursor({ batchSize: ROW_BATCH });
      for await (const row of rows) {
        charge(String(row._id));
        const key = String(row.page);
        // Ascending `_id`, so the smallest of several identical rows is the one kept.
        if (desired.has(key) && !kept.has(key) && revisionId !== null && String(row.fromRevision) === revisionId.toString()) kept.set(key, row._id);
        else stale.push(row._id);
      }
    });
    return { desired, kept, stale };
  };

  /**
   * Swap one source's rows: the desired rows are written and confirmed before the unneeded ones are deleted, so readers see
   * old and new rows overlap rather than none. Not atomic across documents.
   */
  const replaceRows = async (sourceId: Types.ObjectId, revisionId: Types.ObjectId | null, targets: readonly Types.ObjectId[], io: BacklinkIo) => {
    const { desired, kept, stale } = await planReplacement(sourceId, revisionId, targets, io);
    const now = new Date();

    for (const batch of chunked([...kept.values()], ROW_BATCH)) {
      await io('write', () => Backlink.updateMany({ _id: { $in: batch } }, { $set: { updatedAt: now } }).exec());
    }
    const missing = [...desired].filter(([key]) => !kept.has(key)).map(([, target]) => target);
    for (const batch of chunked(missing, ROW_BATCH)) {
      await io('write', () => Backlink.insertMany(batch.map((page) => ({ page, fromPage: sourceId, fromRevision: revisionId, updatedAt: now }))));
    }

    const readBack = async () => {
      const rows: BacklinkDocument[] = [];
      for (const batch of chunked([...desired.values()], ROW_BATCH)) {
        rows.push(...(await io('read', () => Backlink.find({ fromPage: sourceId, fromRevision: revisionId, page: { $in: batch } }).read('primary'))));
      }
      return rows;
    };
    const failWrite = () => new BacklinkRebuildError('backlink-write-failed', sourceId.toString());

    if (stale.length > 0) {
      const present = new Set((await readBack()).map((row) => String(row.page)));
      if (present.size !== desired.size) throw failWrite();
      for (const batch of chunked(stale, ROW_BATCH)) {
        await io('write', () => Backlink.deleteMany({ _id: { $in: batch }, fromPage: sourceId }).exec());
      }
    }

    const rows = await readBack();
    if (rows.length !== desired.size || new Set(rows.map((row) => String(row.page))).size !== desired.size) throw failWrite();
    return { rows, written: rows.length };
  };

  backlinkSchema.statics.replaceSourceBacklinks = function (sourceId: Types.ObjectId, revisionId: Types.ObjectId | null, targets: readonly Types.ObjectId[]) {
    return replaceRows(sourceId, revisionId, targets, rebuildIo(sourceId.toString()));
  };

  backlinkSchema.statics.createBySavedPage = async function (savedPage) {
    if (typeof savedPage.revision?.body !== 'string') {
      throw new Error('no revision/body in savedPage');
    }

    // Extraction and resolution finish before any row is touched, so a throw there leaves the previous rows in place.
    const targets = await Backlink.computeBacklinkTargets({ _id: savedPage._id, path: savedPage.path, revision: savedPage.revision });
    const { rows } = await replaceRows(savedPage._id, savedPage.revision._id, targets, rawIo);
    debug('All backlinks saved (%d)', rows.length);
    return rows;
  };

  backlinkSchema.statics.rebuildAllPages = async function (options: BacklinkRebuildOptions, onPageRows?: (rows: BacklinkDocument[]) => void) {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const scanIo = rebuildIo(null);
    const summary: BacklinkRebuildSummary = {
      pagesScanned: 0,
      backlinksWritten: 0,
      backlinksExpected: 0,
      orphanRows: 0,
      interrupted: false,
    };
    const stopRequested = () => {
      if (options.shouldStop?.()) summary.interrupted = true;
      return summary.interrupted;
    };

    // The Page reads stay inline rather than behind a wrapper: the Revision read registry traces each Revision id back to a
    // Page query in this function. So failures are named here, and the writes name their own.
    let currentPageId: string | null = null;
    try {
      const lastPage = await Page.findOne({}).sort({ _id: -1 }).select('_id').read('primary').lean();
      let after: Types.ObjectId | null = null;
      while (lastPage && !stopRequested()) {
        const range: Record<string, unknown> = after ? { $gt: after, $lte: lastPage._id } : { $lte: lastPage._id };
        const pages = (await Page.find({ _id: range })
          .sort({ _id: 1 })
          .limit(PAGE_BATCH)
          .select(SOURCE_PROJECTION)
          .read('primary')
          .lean()) as unknown as SourceState[];
        if (pages.length === 0) break;
        after = pages[pages.length - 1]._id;

        for (const scanned of pages) {
          if (stopRequested()) break;
          const pageId = scanned._id.toString();
          currentPageId = pageId;
          const io = rebuildIo(pageId);

          let source: SourceState | null = scanned;
          // A save running beside the rebuild can move the source; one retry from its latest state, then stop.
          for (let attempt = 1; source !== null; attempt += 1) {
            if (attempt > 2) throw new BacklinkRebuildError('backlink-source-changed', pageId);
            const state: SourceState = source;
            let revisionId: Types.ObjectId | null = null;
            let targets: Types.ObjectId[] = [];

            if (state.revision && typeof state.redirectTo !== 'string') {
              // R-B: only the Revision the Page's own pointer leads to. Lean, so a non-string body is not cast to a String.
              const revision = await Revision.findById(state.revision).select('body meta contentType page authorizationStage').read('primary').lean();
              const usable =
                revision !== null && isCanonicalPointerRow(revision, state._id) && (revision.contentType === 'artifact' || typeof revision.body === 'string');
              if (!usable) {
                source = (await Page.findById(state._id).select(SOURCE_PROJECTION).read('primary').lean()) as unknown as SourceState | null;
                if (source !== null && isSameSource(source, state)) throw new BacklinkRebuildError('backlink-read-failed', pageId);
                continue;
              }
              revisionId = state.revision;
              targets = await Backlink.computeBacklinkTargets({ _id: state._id, path: state.path, revision });
            }

            source = (await Page.findById(state._id).select(SOURCE_PROJECTION).read('primary').lean()) as unknown as SourceState | null;
            if (source === null || !isSameSource(source, state)) continue;

            let rows: BacklinkDocument[] = [];
            if (options.dryRun) {
              await planReplacement(state._id, revisionId, targets, io);
            } else {
              rows = (await replaceRows(state._id, revisionId, targets, io)).rows;
              source = (await Page.findById(state._id).select(SOURCE_PROJECTION).read('primary').lean()) as unknown as SourceState | null;
              if (source === null || !isSameSource(source, state)) continue;
            }

            summary.backlinksExpected += targets.length;
            summary.backlinksWritten += rows.length;
            onPageRows?.(rows);
            break;
          }

          summary.pagesScanned += 1;
          options.onProgress?.({ stage: 'pages', pagesScanned: summary.pagesScanned });
          currentPageId = null;
        }
      }
    } catch (err) {
      if (err instanceof BacklinkRebuildError) throw err;
      throw new BacklinkRebuildError('backlink-read-failed', currentPageId);
    }

    // Rows whose source Page is gone; no source above ever visits them.
    const lastRow = summary.interrupted ? null : await scanIo('read', () => Backlink.findOne({}).sort({ _id: -1 }).select('_id').read('primary').lean());
    let afterRow: Types.ObjectId | null = null;
    while (lastRow && !stopRequested()) {
      options.onProgress?.({ stage: 'orphans', pagesScanned: summary.pagesScanned });
      const range: Record<string, Types.ObjectId> = afterRow ? { $gt: afterRow, $lte: lastRow._id } : { $lte: lastRow._id };
      const rows = await scanIo('read', () => Backlink.find({ _id: range }).sort({ _id: 1 }).limit(ROW_BATCH).select('_id fromPage').read('primary').lean());
      if (rows.length === 0) break;
      afterRow = rows[rows.length - 1]._id;

      const sourceIds = rows.map((row) => row.fromPage).filter(Boolean);
      const existing = await scanIo('read', () =>
        Page.find({ _id: { $in: sourceIds } })
          .select('_id')
          .read('primary')
          .lean(),
      );
      const existingIds = new Set(existing.map((page) => String(page._id)));
      const orphans = rows.filter((row) => !existingIds.has(String(row.fromPage))).map((row) => row._id);
      if (orphans.length === 0) continue;
      if (options.dryRun) {
        summary.orphanRows += orphans.length;
      } else {
        const result = await scanIo('write', () => Backlink.deleteMany({ _id: { $in: orphans } }).exec());
        summary.orphanRows += result.deletedCount ?? 0;
      }
    }

    return summary;
  };

  // Kept for plugin-facing callers: the rows of each source Page that has any. The CLI collects nothing.
  backlinkSchema.statics.createByAllPages = async function () {
    const collected: BacklinkDocument[][] = [];
    await Backlink.rebuildAllPages({ dryRun: false }, (rows) => {
      if (rows.length > 0) collected.push(rows);
    });
    return collected;
  };

  const Backlink = model<BacklinkDocument, BacklinkModel>('BackLink', backlinkSchema);

  return Backlink;
};
