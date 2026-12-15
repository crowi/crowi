import type { RevisionReadScope } from 'src/repository/revision-repository';

export type PageRevisionReadAuthorizer = (
  request: Readonly<{ pageId: string; actorId: string }>,
) => Promise<{ kind: 'hidden' } | { kind: 'allowed'; scope: RevisionReadScope }>;
