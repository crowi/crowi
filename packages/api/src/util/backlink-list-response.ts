import type { Backlink } from '@crowi/api-contract';

import type { BacklinkReadRow } from 'src/repository/backlink-repository';
import { toISOStringOrNull } from 'src/util/response-fields';
import { toUserPublicResponse } from 'src/util/user-public-response';

/** The public backlink of a selected row; a row whose stored ids could not be read fails here, as the old per-row conversion did. */
export const toBacklinkResponse = (row: BacklinkReadRow, pageId: string): Backlink => {
  if (row.kind === 'invalid-id') throw new Error('a stored backlink id could not be converted');
  const { author } = row.fromRevision;
  return {
    _id: row.id,
    page: pageId,
    fromPage: { _id: row.fromPage.id, path: row.fromPage.path },
    fromRevision: { _id: row.fromRevision.id, author: author === null ? null : toUserPublicResponse(author) },
    updatedAt: toISOStringOrNull(row.storedUpdatedAt as Date | string | null | undefined) ?? new Date(0).toISOString(),
  };
};
