import { isValidObjectId } from 'src/util/object-id';

import { PAGE_NOT_FOUND_BODY } from './errors';

/**
 * The HTTP steps every related read of one Page shares (viewers, watch state, likers, comments): a malformed page id
 * is a 400 with the route's own body, a hidden page the one 404, anything else the projected 200. Failures of the read
 * or the projection are not caught here: each route keeps the error handling it already had.
 */
export const handleRelatedPageRead = async <I extends Readonly<{ pageId: string }>, R extends Readonly<{ kind: 'ok' }>, Bad, Body>(
  input: I,
  read: (input: I) => Promise<R | Readonly<{ kind: 'hidden' }>>,
  invalidBody: Bad,
  project: (result: R) => Body,
): Promise<{ status: 400; body: Bad } | { status: 404; body: typeof PAGE_NOT_FOUND_BODY } | { status: 200; body: Body }> => {
  if (!isValidObjectId(input.pageId)) return { status: 400, body: invalidBody };
  const result = await read(input);
  if (result.kind === 'hidden') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  return { status: 200, body: project(result as R) };
};
