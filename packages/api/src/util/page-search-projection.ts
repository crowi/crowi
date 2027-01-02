import type { SearchableDoc, SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { STATUS_PUBLISHED } from 'src/models/page';
import { hasStoredUpdateDate } from 'src/models/page-read-evidence';
import { populateCanonicalRevisions } from 'src/service/page-access/revision-reachability';
import { readRequestAuthority, type RequestAuthority } from 'src/service/page-authorization-evaluator';
import { createLogger } from './logger';
import { isPopulatedRevision, type PageLike } from './page-response';
import { isPopulatedUser, toStringId } from './ts-rest-helpers';

/**
 * The projection of one Page into its search document, shared by the per-Page search work and its maintenance
 * repair: the readiness check, the fresh read, the target rule and the document. Nothing here writes to the driver.
 */

export const SEARCH_INDEX_MODULE = 'crowi:util:page-search-index';
const log = { warn: (message: string, code: string) => createLogger(SEARCH_INDEX_MODULE).warn(message, { code, module: SEARCH_INDEX_MODULE }) };

const ALIAS_CONFLICT = 'SEARCH_INDEX_ALIAS_CONFLICT';
const MAP_FAILED = 'SEARCH_INDEX_MAP_FAILED';

export type SearchIndexFailureReason =
  | typeof ALIAS_CONFLICT
  | 'SEARCH_INDEX_FETCH_FAILED'
  | typeof MAP_FAILED
  | 'SEARCH_INDEX_WRITE_FAILED'
  | 'SEARCH_INDEX_REMOVE_FAILED';

export type SearchIndexSyncResult = { ok: true } | { ok: false; reason: SearchIndexFailureReason };

export const SEARCH_INDEX_FAILURE_REASONS: readonly SearchIndexFailureReason[] = [
  ALIAS_CONFLICT,
  'SEARCH_INDEX_FETCH_FAILED',
  MAP_FAILED,
  'SEARCH_INDEX_WRITE_FAILED',
  'SEARCH_INDEX_REMOVE_FAILED',
];

export const isSearchIndexFailureReason = (value: unknown): value is SearchIndexFailureReason =>
  typeof value === 'string' && (SEARCH_INDEX_FAILURE_REASONS as readonly string[]).includes(value);

/**
 * The fixed reason for a failure at one stage. A driver's alias conflict or mapping failure keeps its own code
 * whatever stage surfaced it; nothing from the raw error is carried.
 */
export function reasonFor(err: unknown, stage: SearchIndexFailureReason): SearchIndexFailureReason {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (code === ALIAS_CONFLICT) {
    log.warn('search index alias name is held by a concrete index', ALIAS_CONFLICT);
    return ALIAS_CONFLICT;
  }
  if (code === MAP_FAILED) return MAP_FAILED;
  return stage;
}

/**
 * Whether the driver can take single-document writes now. `false` (no index built yet) is a successful no-op for
 * every caller; a failure of the check itself is a fetch failure, or the alias conflict.
 */
export async function readiness(searcher: SearchDriver): Promise<true | false | SearchIndexFailureReason> {
  if (!searcher.isIndexingAvailable) return true;
  try {
    return await searcher.isIndexingAvailable();
  } catch (err) {
    return reasonFor(err, 'SEARCH_INDEX_FETCH_FAILED');
  }
}

/**
 * Status keep-set for the search index: published or legacy-null only, the same boundary the search hydration and
 * the rebuild's `shouldIndex` apply. An excluded page is removed rather than skipped, so a page entering a
 * path-move transition drops out of the index and comes back once it settles.
 */
const isExcludedFromIndexByStatus = (status: string | null | undefined): boolean => !(status === null || status === undefined || status === STATUS_PUBLISHED);

/**
 * A page belongs in the index when it is a real page (no redirect) in an indexable status whose current revision
 * exists and has a non-empty body. An access-transition marker is not a reason to leave it out: the search
 * hydration hides marked pages.
 */
const isIndexTarget = (page: PageLike): boolean =>
  page.redirectTo == null &&
  !isExcludedFromIndexByStatus(page.status) &&
  isPopulatedRevision(page.revision) &&
  typeof page.revision.body === 'string' &&
  page.revision.body !== '';

/** The authorization meta keys of one page snapshot. Omitted when the page has no effective policy; a missing generation is 0. */
function accessMeta(id: string, page: PageLike): Record<string, unknown> {
  if (page.effectiveAccessPolicyId == null) return {};
  const policyId = toStringId(page.effectiveAccessPolicyId);
  return { effective_policy_id: policyId, access_generation: page.accessGeneration ?? 0, access_claim_key: `${id}:${policyId}` };
}

/** Only the legacy search filter reads `granted_users`, so under model authority the document does not carry it. */
function toSearchableDoc(id: string, target: PageLike, likeCount: number, mode: RequestAuthority['mode']): SearchableDoc {
  if (!isPopulatedRevision(target.revision)) throw new Error('revision is not populated');
  const creator = isPopulatedUser(target.creator) ? target.creator : null;
  // RFC-0020 — an artifact page's body is HTML, not prose; indexing it would make an agent-authored document's raw
  // markup searchable text. Only `body` is affected: the page is still findable by path.
  const isArtifact = target.contentType === 'artifact';
  return {
    id,
    path: target.path,
    body: isArtifact ? '' : target.revision.body,
    meta: {
      username: creator?.username,
      grant: target.grant,
      ...(mode === 'model' ? {} : { granted_users: (target.grantedUsers ?? []).map(toStringId) }),
      comment_count: target.commentCount ?? 0,
      like_count: likeCount,
      created_at: target.createdAt,
      updated_at: target.updatedAt,
      // Only a row that stores a real date may enter the driver's newest-first sequence.
      feed_time_eligible: hasStoredUpdateDate(target),
      ...accessMeta(id, target),
    },
  };
}

/**
 * The Page read fresh from the primary, and its revision populated from that same read's canonical pointer — a
 * staged row attached only when its stage names the Page — so the search document is built from one snapshot.
 */
async function refetchPopulated(crowi: Crowi, id: string): Promise<PageLike | null> {
  const Page = crowi.model('Page');
  const page = await Page.findById(id).read('primary').populate('creator');
  if (!page) return null;
  const [populated] = await populateCanonicalRevisions(crowi, [page]);
  return populated as unknown as PageLike;
}

export type SearchProjection = { kind: 'index'; doc: SearchableDoc } | { kind: 'remove' } | { kind: 'failed'; reason: SearchIndexFailureReason };

/**
 * What the index should hold for `id` right now, from a fresh read: its document, or its removal (gone, or not an
 * index target). A failed read, like count or mapping is a failure before any driver call — never "absent".
 */
export async function projectPageForSearch(crowi: Crowi, id: string): Promise<SearchProjection> {
  let fresh: PageLike | null;
  try {
    fresh = await refetchPopulated(crowi, id);
  } catch (err) {
    return { kind: 'failed', reason: reasonFor(err, 'SEARCH_INDEX_FETCH_FAILED') };
  }
  if (!fresh || !isIndexTarget(fresh)) return { kind: 'remove' };
  let likeCount: number;
  try {
    likeCount = await crowi.model('Like').countByPageId(new Types.ObjectId(id));
  } catch {
    return { kind: 'failed', reason: 'SEARCH_INDEX_FETCH_FAILED' };
  }
  try {
    return { kind: 'index', doc: toSearchableDoc(id, fresh, likeCount, readRequestAuthority(crowi).mode) };
  } catch {
    return { kind: 'failed', reason: MAP_FAILED };
  }
}
