import type { PageCallerAccess } from '@crowi/api-contract';

import type { PageRepository, PageViewRow } from 'src/repository/page-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import { type PageListRelationCounts, type PageListRelationDependencies, readPageRelationCounts } from 'src/service/page-list-relations';
import type { PageReadAuthorizer, PageViewReadInput, PageViewReadScope, PageViewTarget, ReadPageViewCallerAccess } from 'src/service/page-read-authorizer';
import type { ComputeRevisionRenderArtifacts, RevisionRenderArtifacts } from 'src/service/revision-render-artifacts';

export type PageViewInput = Readonly<{ target: PageViewTarget; actorId: string; credential: CallerAccessCredential }>;

export type PageViewResult =
  | { kind: 'hidden' }
  | { kind: 'forbidden' }
  | Readonly<{
      kind: 'ok';
      row: PageViewRow;
      relations: PageListRelationCounts;
      access: PageCallerAccess | null;
      artifacts: RevisionRenderArtifacts | null;
    }>;

export type GetPageView = (input: PageViewInput) => Promise<PageViewResult>;

export type PageViewDependencies = PageListRelationDependencies &
  Readonly<{
    authorizer: PageReadAuthorizer<PageViewReadScope, PageViewReadInput>;
    pages: Pick<PageRepository, 'findView'>;
    readCallerAccess: ReadPageViewCallerAccess;
    computeRenderArtifacts: ComputeRevisionRenderArtifacts;
  }>;

/**
 * The render artifacts of the Revision a row shows. The selected Revision's own kind decides what renders, never the
 * Page's contentType: only a Markdown Revision with its render source is rendered; an artifact (or a missing) Revision has none.
 */
export const computePageViewArtifacts = async (
  compute: ComputeRevisionRenderArtifacts,
  row: PageViewRow,
  actorId: string,
): Promise<RevisionRenderArtifacts | null> => {
  const { revision, renderSource } = row;
  return revision && renderSource && (renderSource.contentType ?? 'markdown') === 'markdown'
    ? compute({
        storedMeta: renderSource.meta,
        storedAst: renderSource.renderedAst,
        body: renderSource.body,
        actor: { kind: 'user', userId: actorId },
        storedRendererVersion: renderSource.rendererVersion,
        pageId: row.id,
      })
    : null;
};

/** Records that `actorId` looked at `pageId`. Never part of what a view answers. */
export type RecordRecentlyViewedPage = (actorId: string, pageId: string) => Promise<void>;

/**
 * One Page shown to one actor: authorize, read the row the authorization allowed, then the caller's access and the
 * relation counts together, and render the selected Revision. A refusal or a missing version answers before anything
 * else is read; an unexpected failure rejects.
 */
export const createPageViewService =
  (deps: PageViewDependencies): GetPageView =>
  async ({ target, actorId, credential }) => {
    const scope = await deps.authorizer({ target, actorId, deniedRead: 'forbidden' });
    if (scope.kind !== 'allowed') return { kind: scope.kind };
    const row = await deps.pages.findView(scope);
    if (row === null) return { kind: 'hidden' };

    const [access, relationsOf] = await Promise.all([deps.readCallerAccess(scope, credential), readPageRelationCounts(deps, [row.id], actorId)]);

    const artifacts = await computePageViewArtifacts(deps.computeRenderArtifacts, row, actorId);
    return { kind: 'ok', row, relations: relationsOf(row.id), access, artifacts };
  };
