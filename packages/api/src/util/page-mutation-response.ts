import type { PageLikeResult } from 'src/service/page-like';

import { toPageCommonResponseFields } from 'src/util/page-list-response';
import { type ProjectedPageResponse, toPageViewRevisionResponse } from 'src/util/page-view-response';

/** The Page a like or unlike answers with: the default Page response, without Revision meta, AST or caller access. */
export const toPageMutationResponse = ({ row, relations }: Extract<PageLikeResult, { kind: 'ok' }>): ProjectedPageResponse => ({
  _id: row.id,
  path: row.path,
  revision: row.revision ? toPageViewRevisionResponse(row.revision) : undefined,
  ...toPageCommonResponseFields({ ...row, ...relations }),
});
