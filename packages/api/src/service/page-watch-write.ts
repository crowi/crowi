import type { WatcherRepository } from 'src/repository/watcher-repository';
import type { WatchStatusInput, WatchStatusResult } from 'src/service/page-relations-read';
import { authorizeRelatedPageRead, type PageReadAuthorizer } from 'src/service/page-read-authorizer';

export type WatchStatusWriteInput = WatchStatusInput & Readonly<{ watching: boolean }>;
export type SetWatchStatus = (input: WatchStatusWriteInput) => Promise<WatchStatusResult>;

/** Stores the actor's own choice to watch or ignore a Page they may read. Nothing else changes: no activity, no notification. */
export const createWatchStatusWriteService =
  (deps: Readonly<{ authorizer: PageReadAuthorizer; watchers: Pick<WatcherRepository, 'setWatching'> }>): SetWatchStatus =>
  async ({ pageId, actorId, watching }) => {
    const gate = await authorizeRelatedPageRead(deps.authorizer, { pageId, actorId });
    if (gate.kind === 'hidden') return { kind: 'hidden' };
    await deps.watchers.setWatching({ pageId: gate.pageId, userId: actorId, watching });
    return { kind: 'ok', watching };
  };
