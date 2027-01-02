import type { RevisionDetailRow, RevisionRepository } from 'src/repository/revision-repository';
import type { PageRevisionReadAuthorizer } from 'src/service/page-revision-read-authorizer';
import type { ComputeRevisionRenderArtifacts, RevisionRenderArtifacts } from 'src/service/revision-render-artifacts';

export type RevisionDetailInput = Readonly<{ id: string; actorId: string }>;
export type RevisionsByIdsInput = Readonly<{ ids: readonly string[]; actorId: string }>;

export type RevisionDetailResult = { kind: 'hidden' } | { kind: 'ok'; row: RevisionDetailRow; artifacts?: RevisionRenderArtifacts };
export type RevisionsByIdsResult = { kind: 'hidden' } | { kind: 'ok'; rows: readonly RevisionDetailRow[] };

export type GetRevision = (input: RevisionDetailInput) => Promise<RevisionDetailResult>;
export type GetRevisionsByIds = (input: RevisionsByIdsInput) => Promise<RevisionsByIdsResult>;

export type RevisionDetailDeps = Readonly<{
  revisions: Pick<RevisionRepository, 'findOwnerPageId' | 'findReachable'>;
  authorizer: PageRevisionReadAuthorizer;
  computeRenderArtifacts: ComputeRevisionRenderArtifacts;
}>;

export type RevisionsByIdsDeps = Readonly<{
  revisions: Pick<RevisionRepository, 'findOwnerPageId' | 'findManyReachable'>;
  authorizer: PageRevisionReadAuthorizer;
}>;

export const createRevisionDetailService =
  (deps: RevisionDetailDeps): GetRevision =>
  async ({ id, actorId }) => {
    const pageId = await deps.revisions.findOwnerPageId([id]);
    if (pageId === null) return { kind: 'hidden' };
    const authorized = await deps.authorizer({ pageId, actorId });
    if (authorized.kind !== 'allowed') return { kind: 'hidden' };
    const row = await deps.revisions.findReachable(authorized.scope, id);
    if (row === null) return { kind: 'hidden' };
    // An artifact Revision's HTML must never reach the Markdown renderer.
    if ((row.contentType ?? 'markdown') !== 'markdown') return { kind: 'ok', row };
    const artifacts = await deps.computeRenderArtifacts({
      storedMeta: row.meta,
      storedAst: row.renderedAst,
      body: row.body,
      actor: { kind: 'user', userId: actorId },
      storedRendererVersion: row.rendererVersion,
      pageId: authorized.scope.pageId,
    });
    return { kind: 'ok', row, artifacts };
  };

export const createRevisionsByIdsService =
  (deps: RevisionsByIdsDeps): GetRevisionsByIds =>
  async ({ ids, actorId }) => {
    const pageId = await deps.revisions.findOwnerPageId(ids);
    if (pageId === null) return { kind: 'hidden' };
    const authorized = await deps.authorizer({ pageId, actorId });
    if (authorized.kind !== 'allowed') return { kind: 'hidden' };
    const rows = await deps.revisions.findManyReachable(authorized.scope, ids);
    return rows === null ? { kind: 'hidden' } : { kind: 'ok', rows };
  };
