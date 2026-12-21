import type { PageCallerAccess } from '@crowi/api-contract';

import type { PageChildDescendantRow, PageListRowSource, PageViewRow, PortalCandidate } from 'src/repository/page-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { PageListLifecycle, PageListReadScope } from 'src/service/page-list-read-scope';

/**
 * Issues what one actor may list. `sameRequestAs` is a scope this request already had issued for the same actor: the
 * new scope derives from that scope's authorization snapshot instead of resolving the actor again.
 */
export type PageListReadAuthorizer = (
  input: Readonly<{ actorId: string; lifecycle: PageListLifecycle; sameRequestAs?: PageListReadScope }>,
) => Promise<PageListReadScope>;

/** A row the repository returned, which the access projection finds the very record it was read from by identity. */
export type ListAccessTarget = PageListRowSource | PageViewRow;
export type ListAccessBatch =
  | Readonly<{ kind?: never; scope: PageListReadScope; rows: readonly ListAccessTarget[] }>
  /** Sidebar rows: only the ones a scan of the very scope returned are projected, from a fresh read of their ids. */
  | Readonly<{ kind: 'children'; scope: PageListReadScope; rows: readonly PageChildDescendantRow[] }>;
export type ListAccessMap = ReadonlyMap<string, PageCallerAccess | null>;

export type PageListAccessAuthorizer = Readonly<{
  /** Whether the caller may read the historical revision of the portal Page `candidate` names. A refusal is false; other failures reject. */
  authorizePortalRevision: (candidate: PortalCandidate, scope: PageListReadScope) => Promise<boolean>;
  /** Whether a redirect stub the caller may read sits at `path`. Every other outcome, including a failed read, is false. */
  isOccupiedByReadableStub: (path: string, scope: PageListReadScope) => Promise<boolean>;
  /** The caller's access to each batch's rows, one map per batch in order, decided on the snapshot each batch's scope came from. */
  projectCallerAccess: (batches: readonly ListAccessBatch[], credential: CallerAccessCredential) => Promise<readonly ListAccessMap[]>;
}>;

/**
 * Issues a scope through `authorizer` and checks it is the one asked for. `sameRequestAs` is passed only when given.
 * A refusal of the authorizer propagates.
 */
export const issuePageListScope = async (
  authorizer: PageListReadAuthorizer,
  input: Readonly<{ actorId: string; lifecycle: PageListLifecycle; sameRequestAs?: PageListReadScope }>,
): Promise<PageListReadScope> => {
  const scope = await authorizer(input);
  if (scope.actorId !== input.actorId || scope.lifecycle !== input.lifecycle) throw new Error('the list scope was issued for another actor or lifecycle');
  return scope;
};
