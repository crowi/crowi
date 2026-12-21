import type { PageListReadScope } from 'src/service/page-list-read-scope';
import type { UserPublicSource } from 'src/util/user-public-response';

/** Positions in the readable set: `offset` rows are skipped, then at most `fetchLimit` are read. */
export type BacklinkReadWindow = Readonly<{ offset: number; fetchLimit: number }>;

/**
 * One readable backlink with its source Page and recorded source Revision as plain values. `storedUpdatedAt` is the
 * stored value untouched (a Date normally; older rows may hold another type, null or nothing). `invalid-id` stands
 * for a stored row whose ids could not be turned into strings; it still occupies its place in the window.
 */
export type BacklinkReadRow =
  | Readonly<{
      kind: 'row';
      id: string;
      fromPage: Readonly<{ id: string; path: string }>;
      fromRevision: Readonly<{ id: string; author: UserPublicSource | null }>;
      storedUpdatedAt: unknown;
    }>
  | Readonly<{ kind: 'invalid-id' }>;

export interface BacklinkRepository {
  /** The readable backlinks of `targetId` under `scope` (lifecycle `any`), newest first, with `window` applied to the readable rows. */
  listReadableByTarget(targetId: string, scope: PageListReadScope, window: BacklinkReadWindow): Promise<readonly BacklinkReadRow[]>;
}
