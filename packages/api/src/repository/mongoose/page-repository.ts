import { Types } from 'mongoose';

import { pageListScopeToViewer } from 'src/models/page-list-read-filter';
import { creatorPageListMatch } from 'src/models/page-visibility';
import type { AuthorizedLocatedPageRead, LocatedPageRead, PageDocument, PageModel } from 'src/models/page';
import type { ModelAccessHandle } from 'src/service/page-authorization-evaluator';
import type { PageViewTarget } from 'src/service/page-read-authorizer';
import { PAGE_LIST_PAGE_SELECT } from 'src/util/page-list-projection';
import { toPageListRowSource, toPageViewRowSource } from 'src/util/page-response';

import type { PageListResult, PageRepository, PageViewReadEvidence } from '../page-repository';

/** What one view authorization decided, kept for the reads that follow it: the Page row and Revision it allowed, who for, and the access snapshot it was decided under. */
export type PageViewReadRecord = {
  authorized: AuthorizedLocatedPageRead;
  actorId: string;
  handle: ModelAccessHandle | undefined;
  /** False until `findView` has completed the read; then true and `page` is the Page the row was made from. */
  completed: boolean;
  page?: PageDocument;
};

/**
 * Joins the authorizer that decides a view with the repository that reads it, so both work on one fetched row and one
 * set of evidence. A scope is only known to the instance that issued it, and is kept just for that one view.
 */
export type MongoosePageViewStorage = Readonly<{
  locate: (target: PageViewTarget) => Promise<LocatedPageRead | null>;
  remember: (scope: PageViewReadEvidence, record: PageViewReadRecord) => void;
  get: (scope: PageViewReadEvidence) => PageViewReadRecord;
}>;

export const createMongoosePageRepository = (pages: PageModel): PageRepository & { viewStorage: MongoosePageViewStorage } => {
  const records = new WeakMap<PageViewReadEvidence, PageViewReadRecord>();
  const viewStorage: MongoosePageViewStorage = {
    locate: (target) =>
      pages.locatePageForRead(
        target.kind === 'id' ? { kind: 'id', pageId: target.pageId } : { kind: 'path', path: target.path, revisionId: target.revisionId },
      ),
    remember: (scope, record) => {
      if (records.has(scope)) throw new Error('A page view scope is already bound to a read');
      records.set(scope, record);
    },
    get: (scope) => {
      const record = records.get(scope);
      if (!record) throw new Error('Unknown page view scope');
      return record;
    },
  };

  // The author and last editor are populated here (the Revision's author comes with `findListByCreator`), so a row leaves
  // this adapter as plain values.
  const toResult = async (rawPages: PageDocument[], total: number): Promise<PageListResult> => {
    const populated = (await pages.populate(rawPages, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as unknown as PageDocument[];
    return { rows: populated.map(toPageListRowSource), total };
  };

  return {
    viewStorage,
    findView: async (scope) => {
      const record = viewStorage.get(scope);
      const page = await pages.completeLocatedPageRead(record.authorized);
      if (page === null) return null;
      record.page = page;
      record.completed = true;
      return toPageViewRowSource(page);
    },
    // The rows and the count share `creatorPageListMatch` and the one viewer, and run in parallel.
    listByCreator: async (creatorId, scope, { limit, offset }) => {
      const viewer = pageListScopeToViewer(scope);
      const creator = new Types.ObjectId(creatorId);
      const [rawPages, total] = await Promise.all([
        pages.findListByCreator({ _id: creator }, { limit, offset, select: PAGE_LIST_PAGE_SELECT }, viewer),
        pages.countDocuments(creatorPageListMatch(creator, viewer)),
      ]);
      return toResult(rawPages, total);
    },
    listSubpagesByUserNamespace: async (prefix, scope, window) => {
      const { rawPages, total } = await pages.findSubpagesByUserNamespace(prefix, pageListScopeToViewer(scope), window);
      return toResult(rawPages, total);
    },
  };
};
