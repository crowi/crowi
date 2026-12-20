import Debug from 'debug';

import type { RenderedAstValue } from '@crowi/api-contract';

import type { RevisionRenderMeta } from 'src/repository/revision-repository';
import type { GetRevision, GetRevisionsByIds } from 'src/service/revision-detail';
import { isValidObjectId } from 'src/util/object-id';
import type { PickRenderedAstShape } from 'src/util/rendered-ast-value';
import { type RevisionBaseJson, toRevisionBodyResponse } from 'src/util/revision-response';

import { invalidRequestBody, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:revision');

export const MAX_REVISION_IDS = 10;

export type RevisionDetailHttpInput = Readonly<{ id: string; actorId: string; astVersion?: number }>;
export type RevisionsByIdsHttpInput = Readonly<{ ids: string; actorId: string }>;

export type { PickRenderedAstShape };

export type RevisionDetailJson = RevisionBaseJson & {
  body: string;
  meta?: RevisionRenderMeta;
  renderedAst?: RenderedAstValue;
  renderedAstArtifactKey?: string;
};

type RevisionHttpError = { status: 400; body: ReturnType<typeof invalidRequestBody> } | { status: 404; body: typeof PAGE_NOT_FOUND_BODY };

export type RevisionDetailHttpResult = RevisionHttpError | { status: 200; body: { revision: RevisionDetailJson } };
export type RevisionsByIdsHttpResult = RevisionHttpError | { status: 200; body: { revisions: RevisionDetailJson[] } };

// Service, projection and shape-selection errors are deliberately not caught here: the registration keeps one
// try/catch around this call and the `c.json` serialization, so a failure in either lands on the same 400.
export const handleRevisionDetail = async (
  input: RevisionDetailHttpInput,
  getRevision: GetRevision,
  pickAst: PickRenderedAstShape,
): Promise<RevisionDetailHttpResult> => {
  const { id, actorId, astVersion } = input;
  debug('getRevision called with:', { id, userId: actorId });

  if (!isValidObjectId(id)) {
    return { status: 400, body: invalidRequestBody('Invalid revision id') };
  }

  const result = await getRevision({ id, actorId });
  if (result.kind === 'hidden') {
    return { status: 404, body: PAGE_NOT_FOUND_BODY };
  }
  const revision: RevisionDetailJson = toRevisionBodyResponse(result.row);
  if (result.artifacts) {
    const { meta, renderedAst, renderedAstArtifactKey } = result.artifacts;
    revision.meta = meta;
    // RFC-0023 §9 — envelope for `X-Crowi-Ast-Version: 1` declarants, verbatim bare Root for everyone else.
    revision.renderedAst = pickAst(astVersion, renderedAst);
    revision.renderedAstArtifactKey = renderedAstArtifactKey;
  }
  return { status: 200, body: { revision } };
};

export const handleRevisionsByIds = async (input: RevisionsByIdsHttpInput, getRevisionsByIds: GetRevisionsByIds): Promise<RevisionsByIdsHttpResult> => {
  const { ids, actorId } = input;
  debug('getRevisions called with:', { ids, userId: actorId });

  const idList = ids
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (idList.length === 0) {
    return { status: 400, body: invalidRequestBody('ids is required') };
  }
  if (idList.length > MAX_REVISION_IDS) {
    return { status: 400, body: invalidRequestBody(`ids must contain at most ${MAX_REVISION_IDS} entries`) };
  }
  if (!idList.every(isValidObjectId)) {
    return { status: 400, body: invalidRequestBody('ids contains an invalid revision id') };
  }

  const result = await getRevisionsByIds({ ids: idList, actorId });
  if (result.kind === 'hidden') {
    return { status: 404, body: PAGE_NOT_FOUND_BODY };
  }
  return { status: 200, body: { revisions: result.rows.map(toRevisionBodyResponse) } };
};

export const revisionDetailFailure = (err: unknown): RevisionHttpError => {
  const error = err as Error;
  debug('Error fetching revision:', error.message);
  return { status: 400, body: invalidRequestBody(error.message || 'Failed to fetch revision') };
};

export const revisionsByIdsFailure = (err: unknown): RevisionHttpError => {
  const error = err as Error;
  debug('Error fetching revisions:', error.message);
  return { status: 400, body: invalidRequestBody(error.message || 'Failed to fetch revisions') };
};
