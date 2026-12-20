import type { PageListRow, PageWithRevision, RevisionListRow } from '@crowi/api-contract';
import type { PageListRowSource } from 'src/repository/page-repository';
import type { PageListRelationCounts } from 'src/service/page-list-relations';
import { toISOStringOrNull, toNormalizedPageUser } from 'src/util/response-fields';
import { toRevisionBaseResponse } from 'src/util/revision-response';

// The public keys the detail and list-row serializers share: everything except
// `_id`, `path`, `revision` and `access`. Derived from the contract so a field
// that drifts from the published schema fails type-check.
export type PageResponseFields = Pick<
  PageWithRevision,
  | 'redirectTo'
  | 'status'
  | 'grant'
  | 'creator'
  | 'lastUpdateUser'
  | 'commentCount'
  | 'extended'
  | 'createdAt'
  | 'updatedAt'
  | 'latestRevision'
  | 'likerCount'
  | 'seenUsersCount'
  | 'isLiked'
  | 'contentType'
>;

export type EnrichedListRowFields = Omit<PageListRowSource, 'revision'> & PageListRelationCounts;

// Epoch fallback (not "now") so a document missing timestamps doesn't
// look like it was just created — schema only requires the field be set.
const EPOCH_ISO = new Date(0).toISOString();

export const toPageCommonResponseFields = (source: EnrichedListRowFields): PageResponseFields => ({
  redirectTo: source.redirectTo || null,
  status: (source.status as 'wip' | 'published' | 'deleted' | 'deprecated' | 'draft') || undefined,
  grant: source.grant,
  creator: source.creator ? toNormalizedPageUser(source.creator) : null,
  lastUpdateUser: source.lastUpdateUser ? toNormalizedPageUser(source.lastUpdateUser) : null,
  commentCount: source.commentCount || 0,
  // The stored value is passed through as it is; the published type is narrower than legacy rows.
  extended: source.extended as PageResponseFields['extended'],
  createdAt: toISOStringOrNull(source.createdAt) || EPOCH_ISO,
  updatedAt: toISOStringOrNull(source.updatedAt) || undefined,
  latestRevision: source.latestRevision,
  likerCount: source.likerCount,
  seenUsersCount: source.seenUsersCount,
  isLiked: source.isLiked,
  contentType: (source.contentType ?? 'markdown') as PageResponseFields['contentType'],
});

/** A listed row with its relation counts, as the list-row response: the revision is serialized without body / meta / AST. */
export const toPageListRowResponse = (row: PageListRowSource & PageListRelationCounts): PageListRow => {
  const { revision, ...rest } = row;
  return {
    _id: row.id,
    path: row.path,
    revision: revision ? (toRevisionBaseResponse(revision) as RevisionListRow) : undefined,
    ...toPageCommonResponseFields(rest),
  };
};
