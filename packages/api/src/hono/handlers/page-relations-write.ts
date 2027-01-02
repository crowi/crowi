import type { PageLikeInput, SetPageLike } from 'src/service/page-like';
import type { MarkPageSeen, PageSeenWriteInput } from 'src/service/page-seen-write';
import type { SetWatchStatus, WatchStatusWriteInput } from 'src/service/page-watch-write';
import { toPageMutationResponse } from 'src/util/page-mutation-response';
import type { ProjectedPageResponse } from 'src/util/page-view-response';

import { INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';
import { handleRelatedPageRead } from './_helpers/related-page-read';
import { toSeenUsersBody, type SeenUsersHttpResult, type WatchStatusHttpResult } from './page-relations-read';

export type PageLikeHttpResult =
  | { status: 400; body: typeof INVALID_PAGE_ID_BODY }
  | { status: 404; body: typeof PAGE_NOT_FOUND_BODY }
  | { status: 200; body: { page: ProjectedPageResponse } };

// Failures of the service or the projection are not caught here: they reach the app's error handler as a 500.
export const handlePageLike = (input: PageLikeInput, setPageLike: SetPageLike): Promise<PageLikeHttpResult> =>
  handleRelatedPageRead(input, setPageLike, INVALID_PAGE_ID_BODY, (result) => ({ page: toPageMutationResponse(result) }));

export const handleWatchStatusWrite = (input: WatchStatusWriteInput, setWatchStatus: SetWatchStatus): Promise<WatchStatusHttpResult> =>
  handleRelatedPageRead(input, setWatchStatus, INVALID_PAGE_ID_BODY, (result) => ({ watching: result.watching }));

export const handlePageSeenWrite = (input: PageSeenWriteInput, markPageSeen: MarkPageSeen): Promise<SeenUsersHttpResult> =>
  handleRelatedPageRead(input, markPageSeen, INVALID_PAGE_ID_BODY, toSeenUsersBody);
