import type { Page, PageWithCallerAccess, PageWithRevision, PageWithRevisionAndCallerAccess, Revision, RevisionMetaShape } from '@crowi/api-contract';

import type { RevisionDetailRow, RevisionRenderMeta } from 'src/repository/revision-repository';
import type { PageViewResult } from 'src/service/page-view';

import { type PageResponseFields, toPageCommonResponseFields } from 'src/util/page-list-response';
import { asBareRenderedAst, type PickRenderedAstShape } from 'src/util/rendered-ast-value';
import { toRevisionBodyResponse } from 'src/util/revision-response';

/** `pageToResponse` result: `revision` is absent when the page carries no populated Revision. */
export type ProjectedPageResponse = Pick<Page, '_id' | 'path' | 'access'> & PageResponseFields & { revision?: Revision };
export type ProjectedPageResponseWithCallerAccess = ProjectedPageResponse & Pick<PageWithCallerAccess, 'access'>;

/** Narrows a projected page to one that carries its Revision, keeping any `access` guarantee. */
export const hasProjectedRevision = <T extends ProjectedPageResponse>(page: T): page is T & { revision: Revision } => page.revision !== undefined;

export type RevisionResponseOptions = Readonly<{
  /** Emit `revision.meta`. Off by default: only single-revision reads consume it. */
  withMeta?: boolean;
  /** Emit `revision.renderedAst` and `rendererVersion`. Off by default: the AST is several times the body in size. */
  withRenderedAst?: boolean;
}>;

// Avoids leaking Mongoose internals (the document carries `$__` etc.) into the response shape.
export function pickStoredMeta(stored: RevisionRenderMeta): RevisionMetaShape {
  const out: RevisionMetaShape = {};
  if (stored.toc !== undefined) out.toc = stored.toc;
  if (stored.wikiLinks !== undefined) out.wikiLinks = stored.wikiLinks;
  if (stored.mentions !== undefined) out.mentions = stored.mentions;
  if (stored.codeBlockLanguages !== undefined) out.codeBlockLanguages = stored.codeBlockLanguages;
  // Additive fields, picked the same way as the first four but deliberately not part of the "meta is complete" test.
  if (stored.rawSpaceLinks !== undefined) out.rawSpaceLinks = stored.rawSpaceLinks;
  if (stored.relativeLinks !== undefined) out.relativeLinks = stored.relativeLinks;
  return out;
}

export const resolveRevisionMeta = (stored: RevisionRenderMeta | undefined, emit: boolean | undefined): RevisionMetaShape | undefined => {
  if (!emit) return undefined;
  if (!stored) return undefined;
  const out = pickStoredMeta(stored);
  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * A Revision as the response carries it. An artifact Revision's response carries only its body and kind, never the
 * Markdown-derived fields, whatever is stored: a row that reached this shape some other way (legacy data) must not leak them.
 */
export const toPageViewRevisionResponse = (source: RevisionDetailRow, options: RevisionResponseOptions = {}): Revision => {
  const isMarkdown = (source.contentType ?? 'markdown') === 'markdown';
  return {
    ...(toRevisionBodyResponse(source) as Revision),
    meta: isMarkdown ? resolveRevisionMeta(source.meta, options.withMeta) : undefined,
    ...(isMarkdown && options.withRenderedAst ? { renderedAst: asBareRenderedAst(source.renderedAst), rendererVersion: source.rendererVersion } : {}),
  };
};

/** The detail response of a viewed Page. Computed artifacts (meta, AST, artifact key) replace the stored ones. */
export const toPageViewResponse = (
  result: Extract<PageViewResult, { kind: 'ok' }>,
  astVersion: number | undefined,
  pickAst: PickRenderedAstShape,
): ProjectedPageResponseWithCallerAccess => {
  const { row, relations, access, artifacts } = result;
  const { revision, renderSource: _renderSource, ...rest } = row;
  const projected = revision ? toPageViewRevisionResponse(revision, { withMeta: true, withRenderedAst: true }) : undefined;
  if (projected && artifacts) {
    projected.meta = artifacts.meta;
    // The envelope for `X-Crowi-Ast-Version: 1` declarants, the verbatim bare Root for everyone else.
    projected.renderedAst = pickAst(astVersion, artifacts.renderedAst);
    projected.renderedAstArtifactKey = artifacts.renderedAstArtifactKey;
  }
  return {
    _id: row.id,
    path: row.path,
    revision: projected,
    ...toPageCommonResponseFields({ ...rest, ...relations }),
    access,
  };
};

/**
 * Legacy data: an authorized page whose current Revision is gone is still served 200 with `revision` omitted, which
 * the strict schema (required revision) does not describe. The wire is kept, not an error, and no Revision is invented.
 */
export function withRequiredRevisionForResponse(page: ProjectedPageResponseWithCallerAccess): PageWithRevisionAndCallerAccess;
export function withRequiredRevisionForResponse(page: ProjectedPageResponse): PageWithRevision;
export function withRequiredRevisionForResponse(page: ProjectedPageResponse): PageWithRevision | PageWithRevisionAndCallerAccess {
  if (hasProjectedRevision(page)) return page;
  return page as PageWithRevision;
}
