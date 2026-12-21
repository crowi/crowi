import type { ListRevisionsResponse, RevisionMeta } from '@crowi/api-contract';
import Debug from 'debug';

import type { RevisionListRow, RevisionListUser } from 'src/repository/revision-repository';
import type { ListRevisions, RevisionListInput } from 'src/service/revision-list';
import { isValidObjectId } from 'src/util/object-id';
import { type PageUserResponse, toISOStringOrNull, toPageUserResponse } from 'src/util/response-fields';

import { invalidRequestBody, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:revision');

type RevisionUserJson = PageUserResponse<RevisionListUser>;

// Stored values are passed through as they are (the public schema is stricter than legacy rows), so the
// registration side narrows to the published type only at the 200 `c.json`.
type RevisionMetaJson = Omit<RevisionMeta, 'author' | 'savedBy' | 'contributors' | 'editVia' | 'contentType'> & {
  author: RevisionUserJson | null;
  savedBy?: RevisionUserJson;
  contributors?: RevisionUserJson[];
  editVia?: string | null;
  contentType: string;
};

type RevisionListBody = Omit<ListRevisionsResponse, 'revisions'> & { revisions: RevisionMetaJson[] };

export type RevisionListHttpResult =
  | { status: 200; body: RevisionListBody }
  | { status: 400; body: ReturnType<typeof invalidRequestBody> }
  | { status: 404; body: typeof PAGE_NOT_FOUND_BODY };

const toRevisionMetaResponse = (row: RevisionListRow): RevisionMetaJson => ({
  _id: row.id,
  path: row.path,
  author: row.author ? toPageUserResponse(row.author) : null,
  ...(row.savedBy !== undefined ? { savedBy: toPageUserResponse(row.savedBy) } : {}),
  // Omit `contributors` entirely (not `[]`) for pre-collab rows so their shape stays byte-identical.
  ...(row.contributors !== undefined ? { contributors: row.contributors.map((user) => toPageUserResponse(user)) } : {}),
  ...(row.editVia !== undefined ? { editVia: row.editVia } : {}),
  createdAt: toISOStringOrNull(row.createdAt) ?? new Date(0).toISOString(),
  contentType: row.contentType ?? 'markdown',
});

// Authorization, query and body-building errors are deliberately not caught here: the registration keeps one
// try/catch around this call and the `c.json` serialization, so a failure in either lands on the same 400.
export const handleRevisionList = async (input: RevisionListInput, listRevisions: ListRevisions): Promise<RevisionListHttpResult> => {
  const { pageId, actorId, limit, offset } = input;
  debug('listRevisions called with:', { page_id: pageId, limit, offset, userId: actorId });

  if (!isValidObjectId(pageId)) {
    return { status: 400, body: invalidRequestBody('Invalid page_id') };
  }

  const result = await listRevisions(input);
  if (result.kind === 'hidden') {
    return { status: 404, body: PAGE_NOT_FOUND_BODY };
  }
  return { status: 200, body: { revisions: result.rows.map(toRevisionMetaResponse), pager: result.pager } };
};

export const revisionListFailure = (err: unknown): RevisionListHttpResult => {
  const error = err as Error;
  debug('Error listing revisions:', error.message);

  if (error.message === 'Page not found' || error.message === 'Page is not granted for the user') {
    return { status: 404, body: PAGE_NOT_FOUND_BODY };
  }

  return { status: 400, body: invalidRequestBody(error.message || 'Failed to list revisions') };
};
