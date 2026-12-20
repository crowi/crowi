import { Types } from 'mongoose';

import { pageListScopeToViewer } from 'src/models/page-list-read-filter';
import { creatorPageListMatch } from 'src/models/page-visibility';
import type { PageDocument, PageModel } from 'src/models/page';
import { PAGE_LIST_PAGE_SELECT } from 'src/util/page-list-projection';
import { toPageListRowSource } from 'src/util/page-response';

import type { PageListResult, PageRepository } from '../page-repository';

export const createMongoosePageRepository = (pages: PageModel): PageRepository => {
  // The author and last editor are populated here (the Revision's author comes with `findListByCreator`), so a row leaves
  // this adapter as plain values.
  const toResult = async (rawPages: PageDocument[], total: number): Promise<PageListResult> => {
    const populated = (await pages.populate(rawPages, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as unknown as PageDocument[];
    return { rows: populated.map(toPageListRowSource), total };
  };

  return {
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
