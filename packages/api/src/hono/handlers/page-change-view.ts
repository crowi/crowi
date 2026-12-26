import Debug from 'debug';

import type { PageChangeViewResponse } from '@crowi/api-contract';

import type { GetPageChangeView } from 'src/service/page-change-view';
import { isValidObjectId } from 'src/util/object-id';

import { INTERNAL_ERROR_BODY, invalidRequestBody, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:page-change-view');

export type PageChangeViewHttpInput = Readonly<{ pageId: string; baseRevisionId: string; actorId: string }>;

export type PageChangeViewHttpResult =
  | { status: 400; body: ReturnType<typeof invalidRequestBody> }
  | { status: 404; body: typeof PAGE_NOT_FOUND_BODY }
  | { status: 200; body: PageChangeViewResponse }
  | { status: 500; body: typeof INTERNAL_ERROR_BODY };

export const handlePageChangeView = async (input: PageChangeViewHttpInput, getPageChangeView: GetPageChangeView): Promise<PageChangeViewHttpResult> => {
  const { pageId, baseRevisionId, actorId } = input;
  if (!isValidObjectId(pageId)) return { status: 400, body: invalidRequestBody('Invalid page id') };
  if (!isValidObjectId(baseRevisionId)) return { status: 400, body: invalidRequestBody('Invalid base_revision_id') };

  const result = await getPageChangeView({ pageId, baseRevisionId, actorId });
  if (result.kind === 'hidden') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  const { currentRevisionId, rendererVersion, mode, reason, blocks, changedBlocks } = result.body;
  return {
    status: 200,
    body: {
      page_id: pageId,
      current_revision_id: currentRevisionId,
      base_revision_id: baseRevisionId,
      renderer_version: rendererVersion,
      mode,
      reason,
      blocks: [...blocks],
      changed_blocks: changedBlocks,
    },
  };
};

export const pageChangeViewFailure = (err: unknown): PageChangeViewHttpResult => {
  debug('Error computing page changes:', (err as Error).message);
  return { status: 500, body: INTERNAL_ERROR_BODY };
};
