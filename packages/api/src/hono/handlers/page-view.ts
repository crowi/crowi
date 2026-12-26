import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { GetPageView, RecordRecentlyViewedPage } from 'src/service/page-view';
import { type ProjectedPageResponseWithCallerAccess, toPageViewResponse } from 'src/util/page-view-response';
import type { PickRenderedAstShape } from 'src/util/rendered-ast-value';

import { PAGE_NOT_FOUND_BODY, PAGE_NOT_GRANTED_BODY } from './_helpers/errors';

export type PageViewHttpInput = Readonly<{
  pageId?: string;
  path?: string;
  revisionId?: string;
  actorId: string;
  credential: CallerAccessCredential;
  astVersion?: number;
}>;

export type PageViewHttpResult =
  | { status: 404; body: typeof PAGE_NOT_FOUND_BODY }
  | { status: 403; body: typeof PAGE_NOT_GRANTED_BODY }
  | { status: 200; body: { page: ProjectedPageResponseWithCallerAccess }; pageId: string };

// Service and projection errors are deliberately not caught here: the route keeps one try/catch around this call and
// the `c.json` serialization, so a failure in either lands on the same answer.
export const handlePageView = async (input: PageViewHttpInput, getPageView: GetPageView, pickAst: PickRenderedAstShape): Promise<PageViewHttpResult> => {
  const { pageId, path, revisionId, actorId, credential, astVersion } = input;
  // An id wins over a path; either way it is shown at the requested version. A live Page the caller may not read answers 403 either way.
  const version = { revisionId: revisionId || null };
  const target = pageId ? ({ kind: 'id', pageId, ...version } as const) : path ? ({ kind: 'path', path, ...version } as const) : null;
  if (target === null) return { status: 404, body: PAGE_NOT_FOUND_BODY };

  const result = await getPageView({ target, actorId, credential });
  if (result.kind === 'hidden') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  if (result.kind === 'forbidden') return { status: 403, body: PAGE_NOT_GRANTED_BODY };
  return { status: 200, body: { page: toPageViewResponse(result, astVersion, pickAst) }, pageId: result.row.id };
};

/**
 * Builds the response first, then starts recording the view once and returns without waiting for it: a failed or slow
 * record never changes what the viewer gets, and nothing is recorded for a view that did not produce a response.
 */
export const finishPageViewResponse = <T>(
  makeResponse: () => T,
  record: RecordRecentlyViewedPage,
  actorId: string,
  pageId: string,
  logFailure: (error: unknown) => void,
): T => {
  const response = makeResponse();
  try {
    void Promise.resolve(record(actorId, pageId)).catch(logFailure);
  } catch (error) {
    logFailure(error);
  }
  return response;
};
