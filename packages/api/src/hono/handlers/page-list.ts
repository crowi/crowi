import { LIST_PAGES_PREFIX_LIMIT, LIST_PAGES_PREFIX_OFFSET, type ListPagesRequest, type ListPagesResponse } from '@crowi/api-contract';

import type { ListPagesByPath, PathListDetail, PathListInput, PathListResult } from 'src/service/page-list';
import { toPageCommonResponseFields, toPageListRowResponse } from 'src/util/page-list-response';
import { toPageViewResponse, toPageViewRevisionResponse } from 'src/util/page-view-response';
import type { PickRenderedAstShape } from 'src/util/rendered-ast-value';

export type ListPagesValidationError = { error: { code: 'VALIDATION_ERROR'; message: string } };

const validationError = (message: string): ListPagesValidationError => ({ error: { code: 'VALIDATION_ERROR', message } });

/**
 * The checks a single-field schema cannot express, in a fixed order with fixed messages (the input is never echoed
 * back). They apply only to a `path_prefix` request; without one, `limit=0` and any other number stay valid.
 */
export const validateListPagesQuery = (query: ListPagesRequest): ListPagesValidationError | null => {
  const { path_prefix, path, user, revision_id, include_deleted, limit, offset } = query;
  if (path_prefix === undefined) return null;
  if (path !== undefined || user !== undefined || revision_id !== undefined) {
    return validationError('path_prefix cannot be combined with path, user, or revision_id');
  }
  if (include_deleted) return validationError('path_prefix does not support include_deleted=true');
  const L = LIST_PAGES_PREFIX_LIMIT;
  const O = LIST_PAGES_PREFIX_OFFSET;
  if (!Number.isSafeInteger(limit) || limit < L.min || limit > L.max) return validationError(`limit must be an integer between ${L.min} and ${L.max}`);
  if (!Number.isSafeInteger(offset) || offset < O.min || offset > O.max) return validationError(`offset must be an integer between ${O.min} and ${O.max}`);
  return null;
};

/**
 * The content Page beside a portal path: the stored row without its render artifacts (the client only drives the
 * "make this the portal" banner from it), its Revision serialized with its body but no meta or AST.
 */
const toContentPageResponse = ({ row, relations, access }: PathListDetail): NonNullable<ListPagesResponse['contentPage']> => {
  const { revision, renderSource: _renderSource, ...rest } = row;
  return {
    _id: row.id,
    path: row.path,
    revision: revision ? toPageViewRevisionResponse(revision, {}) : undefined,
    ...toPageCommonResponseFields({ ...rest, ...relations }),
    access,
  };
};

/**
 * The list response of one service result. List rows stay lean (their Revision carries no body, meta or AST); the portal
 * is a full page view, the same projection the page detail uses, including the AST negotiation.
 */
export const toPageListResponse = (result: PathListResult, astVersion: number | undefined, pickAst: PickRenderedAstShape): ListPagesResponse => ({
  pages: result.rows.map(({ row, relations, access }) => ({ ...toPageListRowResponse({ ...row, ...relations }), access })),
  pager: result.pager,
  portalPage: result.portalPage ? toPageViewResponse(result.portalPage, astVersion, pickAst) : null,
  contentPage: result.contentPage ? toContentPageResponse(result.contentPage) : null,
  total: result.total,
  portalPathOccupied: result.portalPathOccupied,
  ...(result.appliedPathPrefix !== undefined ? { appliedPathPrefix: result.appliedPathPrefix } : {}),
});

// Service and projection errors are deliberately not caught here: the route keeps one try/catch around this call and the
// serialization, so a failure in either lands on the same answer.
export const handlePageList = async (
  input: PathListInput,
  list: ListPagesByPath,
  astVersion: number | undefined,
  pickAst: PickRenderedAstShape,
): Promise<ListPagesResponse> => toPageListResponse(await list(input), astVersion, pickAst);
