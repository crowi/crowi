import type { BacklinkReadRow, BacklinkRepository } from 'src/repository/backlink-repository';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import { issuePageListScope } from 'src/service/page-list-read-authorizer';
import type { PageReadAuthorizer } from 'src/service/page-read-authorizer';
import { authorizeRelatedPageRead } from 'src/service/page-read-authorizer';

export type BacklinkListInput = Readonly<{ actorId: string; pageId: string; limit: number; offset: number }>;

export type BacklinkListResult = Readonly<{ kind: 'hidden' }> | Readonly<{ kind: 'ok'; rows: readonly BacklinkReadRow[]; hasNext: boolean }>;

export type ListBacklinks = (input: BacklinkListInput) => Promise<BacklinkListResult>;

export type BacklinkListDependencies = Readonly<{
  authorizer: PageReadAuthorizer;
  listAuthorizer: PageListReadAuthorizer;
  backlinks: Pick<BacklinkRepository, 'listReadableByTarget'>;
}>;

export const createBacklinkListService =
  (deps: BacklinkListDependencies): ListBacklinks =>
  async ({ actorId, pageId, limit, offset }) => {
    const gate = await authorizeRelatedPageRead(deps.authorizer, { pageId, actorId });
    if (gate.kind === 'hidden') return { kind: 'hidden' };

    const scope = await issuePageListScope(deps.listAuthorizer, { actorId, lifecycle: 'any' });
    const rows = await deps.backlinks.listReadableByTarget(gate.pageId, scope, { offset, fetchLimit: limit + 1 });

    return { kind: 'ok', rows: rows.slice(0, limit), hasNext: rows.length > limit };
  };
