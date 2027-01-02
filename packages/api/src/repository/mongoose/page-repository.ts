import { FEED_LIMITS } from '@crowi/api-contract';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { buildPageListReadFilter, pageListScopeToViewer } from 'src/models/page-list-read-filter';
import { creatorPageListMatch, readStartWithPageListMatch } from 'src/models/page-visibility';
import type { AuthorizedLocatedPageRead, LocatedPageRead, PageDocument, PageModel } from 'src/models/page';
import type { ModelAccessHandle } from 'src/service/page-authorization-evaluator';
import type { ListAccessTarget } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { populateCanonicalRevisions } from 'src/service/page-access/revision-reachability';
import type { PageViewTarget } from 'src/service/page-read-authorizer';
import { PAGE_LIST_PAGE_SELECT, PAGE_LIST_REVISION_SELECT } from 'src/util/page-list-projection';
import { toPageListRowSource, toPageMutationRowSource, toPageViewRowSource } from 'src/util/page-response';
import { escapeRegExp } from 'src/util/regex';
import { toStringId } from 'src/util/ts-rest-helpers';

import type {
  PageAutocompleteAnchor,
  PageAutocompleteCandidate,
  PageChildDescendantRow,
  PageListOptions,
  PageListResult,
  PageMutationReadEvidence,
  PageRepository,
  PageViewReadEvidence,
  PortalCandidate,
} from '../page-repository';
import { FeedPageQueryTimeoutError } from '../page-repository';
import {
  buildFeedCandidateFilter,
  buildFeedPageFilter,
  buildFeedPageOptions,
  buildReadableFeedPositionsFilter,
  FEED_QUERY_MAX_TIME_MS,
  MAX_TIME_MS_EXPIRED,
} from './feed-query-filter';

/** What one view authorization decided, kept for the reads that follow it: the Page row and Revision it allowed, who for, and the access snapshot it was decided under. */
export type PageViewReadRecord = {
  authorized: AuthorizedLocatedPageRead;
  actorId: string;
  handle: ModelAccessHandle | undefined;
  /** False until `findView` has completed the read; then true and `page` is the Page the row was made from. */
  completed: boolean;
  page?: PageDocument;
};

/**
 * Joins the authorizer that decides a view with the repository that reads it, so both work on one fetched row and one
 * set of evidence. A scope is only known to the instance that issued it, and is kept just for that one view.
 */
export type MongoosePageViewStorage = Readonly<{
  locate: (target: PageViewTarget) => Promise<LocatedPageRead | null>;
  remember: (scope: PageViewReadEvidence, record: PageViewReadRecord) => void;
  get: (scope: PageViewReadEvidence) => PageViewReadRecord;
}>;

/**
 * What one listing found for its portal Page, kept for the reads that follow: the located Page row, the authorization of
 * the revision to show (the canonical one is the list scope's own; a historical one is added by `rememberAuthorized`),
 * and the Page once completed.
 */
export type PortalReadRecord = {
  scope: PageListReadScope;
  located: LocatedPageRead;
  authorized: AuthorizedLocatedPageRead | null;
  completed: PageDocument | null;
};

/**
 * Joins what a listing reads with the access projection that follows it, for one request: a row is found again only by
 * the very object that was returned, under the very scope it was read with, and a portal candidate only by the
 * object `locatePortal` returned. A row or candidate from another request, or a scope that was copied, is not found.
 */
export type MongoosePageListStorage = Readonly<{
  getCandidate: (candidate: PortalCandidate, scope: PageListReadScope) => PortalReadRecord;
  rememberAuthorized: (candidate: PortalCandidate, scope: PageListReadScope, authorized: AuthorizedLocatedPageRead) => void;
  getRowPage: (row: ListAccessTarget, scope: PageListReadScope) => PageDocument | undefined;
  /** The Page id a sidebar scan returned `row` for, under the very scope it was read with; undefined for any other object or scope. */
  getChildRowId: (row: PageChildDescendantRow, scope: PageListReadScope) => string | undefined;
}>;

/**
 * Joins the authorizer that allows a like or unlike with the response that follows it: the Page it allowed is found
 * again only by the very scope it issued. A scope from another request, another factory or a copy is refused.
 */
export type MongoosePageMutationStorage = Readonly<{
  remember: (scope: PageMutationReadEvidence, page: PageDocument) => void;
  get: (scope: PageMutationReadEvidence) => PageDocument;
}>;

const AUTOCOMPLETE_TIER_LIMIT = 200;

/** Path patterns for a completion, best score first (see `scoreCandidate`). A `q` with a `/` can only match a path, one without only a leaf. */
const autocompletePathTiers = (q: string, anchor: PageAutocompleteAnchor): RegExp[] => {
  const escaped = escapeRegExp(q);
  if (anchor === 'prefix') return [`^${escaped}$`, `^${escaped}`].map((source) => new RegExp(source, 'i'));
  const wholeThenStart = q.includes('/') ? [`^/?${escaped}$`, `^/?${escaped}`] : [`(?:^|/)${escaped}/*$`, `(?:^|/)${escaped}[^/]*/*$`];
  return [...wholeThenStart, escaped].map((source) => new RegExp(source, 'i'));
};

/** `crowi` is needed by `findFeedPage` only. */
export const createMongoosePageRepository = (
  pages: PageModel,
  crowi?: Crowi,
): PageRepository & { viewStorage: MongoosePageViewStorage; listStorage: MongoosePageListStorage; mutationStorage: MongoosePageMutationStorage } => {
  const mutationPages = new WeakMap<PageMutationReadEvidence, PageDocument>();
  const mutationStorage: MongoosePageMutationStorage = {
    remember: (scope, page) => {
      if (mutationPages.has(scope)) throw new Error('A page mutation scope is already bound to a Page');
      mutationPages.set(scope, page);
    },
    get: (scope) => {
      const page = mutationPages.get(scope);
      if (!page) throw new Error('Unknown page mutation scope');
      return page;
    },
  };

  const records = new WeakMap<PageViewReadEvidence, PageViewReadRecord>();
  const viewStorage: MongoosePageViewStorage = {
    locate: (target) =>
      pages.locatePageForRead(
        target.kind === 'id'
          ? { kind: 'id', pageId: target.pageId, revisionId: target.revisionId }
          : { kind: 'path', path: target.path, revisionId: target.revisionId },
      ),
    remember: (scope, record) => {
      if (records.has(scope)) throw new Error('A page view scope is already bound to a read');
      records.set(scope, record);
    },
    get: (scope) => {
      const record = records.get(scope);
      if (!record) throw new Error('Unknown page view scope');
      return record;
    },
  };

  const portalRecords = new WeakMap<PortalCandidate, PortalReadRecord>();
  const rowEvidence = new WeakMap<ListAccessTarget, { scope: PageListReadScope; page: PageDocument }>();
  const portalRecordOf = (candidate: PortalCandidate, scope: PageListReadScope): PortalReadRecord => {
    const record = portalRecords.get(candidate);
    if (!record || record.scope !== scope) throw new Error('Unknown portal candidate');
    return record;
  };
  const childRowEvidence = new WeakMap<PageChildDescendantRow, { scope: PageListReadScope; id: string }>();
  const listStorage: MongoosePageListStorage = {
    getChildRowId: (row, scope) => {
      const evidence = childRowEvidence.get(row);
      return evidence && evidence.scope === scope ? evidence.id : undefined;
    },
    getCandidate: portalRecordOf,
    rememberAuthorized: (candidate, scope, authorized) => {
      const record = portalRecordOf(candidate, scope);
      if (authorized.page !== record.located.page || authorized.target !== record.located.target)
        throw new Error('The authorization is not for this portal candidate');
      record.authorized = authorized;
    },
    getRowPage: (row, scope) => {
      const evidence = rowEvidence.get(row);
      return evidence && evidence.scope === scope ? evidence.page : undefined;
    },
  };

  // The rows leave as plain values; the Page each came from is kept for the access projection of the same request.
  const toListResult = (scope: PageListReadScope, rawPages: readonly PageDocument[], total: number): PageListResult => {
    const rows = rawPages.map((page) => {
      const row = toPageListRowSource(page);
      rowEvidence.set(row, { scope, page });
      return row;
    });
    return { rows, total };
  };

  // The author and last editor are populated here (the Revision's author comes with `findListByCreator`), so a row leaves
  // this adapter as plain values.
  const toResult = async (scope: PageListReadScope, rawPages: PageDocument[], total: number): Promise<PageListResult> => {
    const populated = (await pages.populate(rawPages, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as unknown as PageDocument[];
    return toListResult(scope, populated, total);
  };

  const sortDirection = (order: PageListOptions['order']): 1 | -1 => (order === 'asc' ? 1 : -1);
  const excludedObjectIds = (ids: readonly string[]): Types.ObjectId[] => ids.map((id) => new Types.ObjectId(id));

  const rethrowFeedQueryError = (err: unknown): never => {
    if ((err as { code?: unknown }).code === MAX_TIME_MS_EXPIRED) throw new FeedPageQueryTimeoutError('the feed query timed out');
    throw err;
  };

  // Hydrated on purpose: the access projection needs the documents and the evidence they were read with.
  const toFeedRows = async (crowiInstance: Crowi, scope: PageListReadScope, found: PageDocument[]) => {
    const populated = (await pages.populate(found, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as unknown as PageDocument[];
    const withRevisions = await populateCanonicalRevisions(crowiInstance, populated, { author: true, select: PAGE_LIST_REVISION_SELECT });
    return toListResult(scope, withRevisions, 0).rows;
  };

  return {
    viewStorage,
    listStorage,
    mutationStorage,
    findFeedPage: async ({ limit, ...selection }) => {
      if (!crowi) throw new Error('findFeedPage needs the repository to be built with crowi');
      const { sort, fetchLimit, maxTimeMS } = buildFeedPageOptions(limit);
      let found: PageDocument[];
      try {
        // Authorization is inside the filter: nothing is dropped from the rows afterwards.
        found = await pages.find(buildFeedPageFilter(selection)).sort(sort).limit(fetchLimit).select(PAGE_LIST_PAGE_SELECT).maxTimeMS(maxTimeMS).exec();
      } catch (err) {
        return rethrowFeedQueryError(err);
      }
      return { rows: await toFeedRows(crowi, selection.scope, found.slice(0, limit)), hasMore: found.length > limit };
    },
    countFeedPages: async (selection) => {
      try {
        const found = await pages
          .countDocuments(buildFeedPageFilter(selection), { limit: FEED_LIMITS.maxCount + 1 })
          .maxTimeMS(FEED_QUERY_MAX_TIME_MS)
          .exec();
        return { kind: 'count', value: Math.min(found, FEED_LIMITS.maxCount), capped: found > FEED_LIMITS.maxCount };
      } catch {
        // A count is only shown, so a failed one is reported as unknown; the error can quote the filter.
        return { kind: 'unknown' };
      }
    },
    findFeedPageRevisions: async ({ limit, ...selection }) => {
      const { sort, fetchLimit, maxTimeMS } = buildFeedPageOptions(limit);
      try {
        const found = await pages
          .find(buildFeedPageFilter(selection))
          .sort(sort)
          .limit(fetchLimit)
          .select('_id revision updatedAt path lastUpdateUser')
          .maxTimeMS(maxTimeMS)
          .lean<{ _id: Types.ObjectId; revision?: Types.ObjectId | null; updatedAt?: Date | null; path: string; lastUpdateUser?: Types.ObjectId | null }[]>()
          .exec();
        return {
          rows: found.slice(0, limit).map((doc) => ({
            id: toStringId(doc._id),
            revisionId: doc.revision ? toStringId(doc.revision) : null,
            updatedAt: doc.updatedAt ?? null,
            path: doc.path,
            lastUpdateUserId: doc.lastUpdateUser ? toStringId(doc.lastUpdateUser) : null,
          })),
          hasMore: found.length > limit,
        };
      } catch (err) {
        return rethrowFeedQueryError(err);
      }
    },
    readReadablePageRevisions: async (scope, pageIds) => {
      if (pageIds.length === 0) return [];
      const found = await pages
        .find({ _id: { $in: pageIds.map((id) => new Types.ObjectId(id)) }, $and: [buildPageListReadFilter(scope)] })
        .select('_id revision')
        .lean<{ _id: Types.ObjectId; revision?: Types.ObjectId | null }[]>()
        .exec();
      return found.map((doc) => ({ pageId: toStringId(doc._id), revisionId: doc.revision ? toStringId(doc.revision) : null }));
    },
    // Primary-pinned, as the search walk is: a secondary could still be behind the positions the search driver reported.
    findFeedCandidates: async (input) => {
      if (!crowi) throw new Error('findFeedCandidates needs the repository to be built with crowi');
      if (input.candidates.length === 0) return [];
      let found: PageDocument[];
      try {
        found = await pages.find(buildFeedCandidateFilter(input)).select(PAGE_LIST_PAGE_SELECT).read('primary').maxTimeMS(FEED_QUERY_MAX_TIME_MS).exec();
      } catch (err) {
        return rethrowFeedQueryError(err);
      }
      return toFeedRows(crowi, input.scope, found);
    },
    findReadableFeedPositions: async (input) => {
      if (input.candidates.length === 0) return [];
      try {
        const found = await pages
          .find(buildReadableFeedPositionsFilter(input))
          .select('_id updatedAt')
          .read('primary')
          .maxTimeMS(FEED_QUERY_MAX_TIME_MS)
          .lean<{ _id: Types.ObjectId; updatedAt: Date }[]>()
          .exec();
        return found.map((doc) => ({ id: toStringId(doc._id), updatedAt: doc.updatedAt }));
      } catch (err) {
        return rethrowFeedQueryError(err);
      }
    },
    // Primary-pinned: a secondary could still show a Page that was just deleted.
    existsForRelationWrite: async (pageId) =>
      (await pages
        .countDocuments({ _id: new Types.ObjectId(pageId) })
        .read('primary')
        .exec()) > 0,
    // Primary-pinned: the comparison must see a trash or rename that committed after the Comment was inserted.
    readCommentPostSnapshot: async (pageId) => {
      const page = await pages.findById(new Types.ObjectId(pageId)).select('status path').read('primary').lean().exec();
      return page == null ? null : { status: page.status ?? null, path: page.path };
    },
    // The Page the authorization allowed is populated again as it stands; it is neither read nor authorized anew.
    readMutationResponse: async (scope) => toPageMutationRowSource(await pages.populatePageData(mutationStorage.get(scope), null)),
    findView: async (scope) => {
      const record = viewStorage.get(scope);
      const page = await pages.completeLocatedPageRead(record.authorized);
      if (page === null) return null;
      record.page = page;
      record.completed = true;
      return toPageViewRowSource(page);
    },
    // The rows and the count share `creatorPageListMatch` and the one viewer, and run in parallel.
    listByCreator: async (creatorId, scope, { limit, offset }) => {
      const viewer = pageListScopeToViewer(scope);
      const creator = new Types.ObjectId(creatorId);
      const [rawPages, total] = await Promise.all([
        pages.findListByCreator({ _id: creator }, { limit, offset, select: PAGE_LIST_PAGE_SELECT }, viewer),
        pages.countDocuments(creatorPageListMatch(creator, viewer)),
      ]);
      return toResult(scope, rawPages, total);
    },
    listSubpagesByUserNamespace: async (prefix, scope, window) => {
      const { rawPages, total } = await pages.findSubpagesByUserNamespace(prefix, pageListScopeToViewer(scope), window);
      return toResult(scope, rawPages, total);
    },
    // The rows and the count share the one viewer's `readStartWithPageListMatch`, and run in parallel.
    listByPath: async (path, scope, { limit, offset, sort, order, excludeIds }) => {
      const viewer = pageListScopeToViewer(scope);
      const excluded = excludedObjectIds(excludeIds);
      const [rawPages, total] = await Promise.all([
        pages.findListByStartWith(path, viewer, { limit, offset, sort, desc: sortDirection(order), excludeIds: excluded, select: PAGE_LIST_PAGE_SELECT }),
        pages.countDocuments(readStartWithPageListMatch(path, viewer, { excludeIds: excluded })),
      ]);
      return toResult(scope, rawPages, total);
    },
    listReadable: async (prefix, scope, { limit, offset, sort, order, excludeIds }) => {
      const { rawPages, total } = await pages.findReadableList(pageListScopeToViewer(scope), {
        limit,
        offset,
        sort,
        desc: sortDirection(order),
        excludeIds: excludedObjectIds(excludeIds),
        ...(prefix !== undefined ? { prefix } : {}),
      });
      return toListResult(scope, rawPages, total);
    },
    // Only the readable rows leave, as stored values: no group, count or access is decided here.
    listChildDescendants: async (prefix, scope) => {
      if (scope.lifecycle !== 'live') throw new Error('a child scan reads live pages only');
      const found = await pages
        .find({ path: new RegExp(`^${escapeRegExp(prefix)}`), $and: [buildPageListReadFilter(scope)] })
        .select('_id path status updatedAt lastUpdateUser contentType')
        .lean()
        .exec();
      return found.map((doc) => {
        const id = toStringId(doc._id);
        const row: PageChildDescendantRow = Object.freeze({
          id,
          path: doc.path,
          status: doc.status ?? null,
          contentType: doc.contentType ?? null,
          storedUpdatedAt: doc.updatedAt,
          storedUpdaterRef: doc.lastUpdateUser,
        });
        childRowEvidence.set(row, { scope, id });
        return row;
      });
    },
    findAutocompleteCandidates: async (q, anchor, scope, wanted = AUTOCOMPLETE_TIER_LIMIT) => {
      if (scope.lifecycle !== 'live') throw new Error('a completion reads live pages only');
      const found = new Map<string, PageAutocompleteCandidate>();
      for (const path of autocompletePathTiers(q, anchor)) {
        const rows = await pages
          .find({ path, $and: [buildPageListReadFilter(scope)] })
          .select('_id path updatedAt')
          .sort({ path: 1 })
          .limit(AUTOCOMPLETE_TIER_LIMIT)
          .lean()
          .exec();
        for (const doc of rows) {
          const id = toStringId(doc._id);
          found.set(id, Object.freeze({ id, path: doc.path, storedUpdatedAt: doc.updatedAt }));
        }
        if (found.size >= wanted) break;
      }
      return [...found.values()];
    },
    locatePortal: async (path, revisionId, scope) => {
      const found = await pages.locateListPortalForRead(path, revisionId, scope);
      if (found === null) return null;
      const located = found.kind === 'canonical' ? found.authorized : found.located;
      const candidate: PortalCandidate = Object.freeze({ id: located.page._id.toHexString(), revisionKind: found.kind });
      portalRecords.set(candidate, { scope, located, authorized: found.kind === 'canonical' ? found.authorized : null, completed: null });
      return candidate;
    },
    completePortal: async (candidate, scope) => {
      const record = portalRecordOf(candidate, scope);
      if (record.authorized === null) throw new Error('The portal revision was not authorized');
      const page = await pages.completeLocatedPageRead(record.authorized);
      if (page === null) return null;
      record.completed = page;
      return candidate;
    },
    readPortalRow: async (candidate, scope) => {
      const record = portalRecordOf(candidate, scope);
      if (record.completed === null) throw new Error('The portal was not completed');
      const row = toPageViewRowSource(record.completed);
      rowEvidence.set(row, { scope, page: record.completed });
      return row;
    },
  };
};
