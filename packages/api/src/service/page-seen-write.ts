import type { PageRepository } from 'src/repository/page-repository';
import type { SeenRepository } from 'src/repository/seen-repository';
import { authorizeRelatedPageRead, type PageReadAuthorizer } from 'src/service/page-read-authorizer';
import type { ListSeenUsers, SeenUsersResult } from 'src/service/page-relations-read';

export type PageSeenWriteInput = Readonly<{ pageId: string; actorId: string }>;
export type MarkPageSeen = (input: PageSeenWriteInput) => Promise<SeenUsersResult>;

export type PageSeenWriteDependencies = Readonly<{
  authorizer: PageReadAuthorizer;
  pages: Pick<PageRepository, 'existsForRelationWrite'>;
  seen: Pick<SeenRepository, 'add' | 'removeByPageId' | 'listUserIdsAfterWrite'>;
  listSeenUsers: ListSeenUsers;
}>;

/**
 * Records that the actor viewed a Page they may read, in a fixed order: authorize once, upsert the view row, confirm
 * the Page still exists (taking back what a hard delete raced), then read every viewer back from the primary.
 */
export const createPageSeenWriteService =
  (deps: PageSeenWriteDependencies): MarkPageSeen =>
  async ({ pageId, actorId }) => {
    const gate = await authorizeRelatedPageRead(deps.authorizer, { pageId, actorId });
    if (gate.kind === 'hidden') return { kind: 'hidden' };
    const page = gate.pageId;

    const added = await deps.seen.add(page, actorId);

    // A hard delete can race the write above, whether or not the row was new: take back a row this call may have left.
    if (!(await deps.pages.existsForRelationWrite(page))) {
      if (added.rowPresent) await deps.seen.removeByPageId(page);
      throw new Error('Page not found (deleted during seen)');
    }

    const userIds = await deps.seen.listUserIdsAfterWrite(page);
    return { kind: 'ok', ...(await deps.listSeenUsers({ userIds })) };
  };
