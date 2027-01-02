import type { PageCallerAccess } from '@crowi/api-contract';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { DECISION_PAGE_FIELDS } from 'src/models/page-read-evidence';
import type { MongoosePageListStorage } from 'src/repository/mongoose/page-repository';
import type { PageChildDescendantRow } from 'src/repository/page-repository';
import {
  authorizePageRead,
  createCallerAccessNullReporter,
  getPageListScopeViewer,
  projectViewerCallerAccess,
  readPageListScope,
} from 'src/service/page-authorization-read';
import type { FeedSearchViewerResolver } from 'src/service/feed-search';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { ListAccessMap, PageListAccessAuthorizer, PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { classifyPageReadError } from 'src/service/page-read-authorizer';

export const createPageListReadAuthorizer =
  (crowi: Crowi): PageListReadAuthorizer =>
  ({ actorId, lifecycle, sameRequestAs }) =>
    readPageListScope(crowi, new Types.ObjectId(actorId), lifecycle, sameRequestAs);

/** A scope this process issued, with the viewer it was built with; anything else (a copy, a forgery) is refused. */
const assertIssued = (scope: PageListReadScope): void => {
  if (getPageListScopeViewer(scope) === undefined) throw new Error('the list scope was not issued by this authorizer');
};

/**
 * The search driver's view of an issued list scope: the same actor and authorization snapshot, never resolved a second
 * time. Null when the scope was refused.
 */
export const createFeedSearchViewer = (): FeedSearchViewerResolver => (scope, username) => {
  assertIssued(scope);
  if (scope.kind === 'denied') return null;
  const sets =
    scope.kind === 'model'
      ? {
          modelState: 'ready' as const,
          allowedPolicyIds: [...scope.allowedPolicyIds],
          allowedClaims: scope.allowedClaims.map(({ pageId, policyId }) => ({ pageId, policyId })),
        }
      : { modelState: 'unavailable' as const, allowedPolicyIds: [], allowedClaims: [] };
  return { viewer: { id: scope.actorId, username }, authorization: { level: 'read', authority: scope.authority, ...sets } };
};

/**
 * The decisions a listing needs beside its rows. Each takes the scope the listing itself was issued, so a decision is
 * made for the actor and the authorization snapshot of the same request; only booleans and access values leave.
 */
export const createPageListAccessAuthorizer = (crowi: Crowi, listStorage: MongoosePageListStorage): PageListAccessAuthorizer => {
  const Page = crowi.model('Page');

  const authorizePortalRevision: PageListAccessAuthorizer['authorizePortalRevision'] = async (candidate, scope) => {
    assertIssued(scope);
    const record = listStorage.getCandidate(candidate, scope);
    try {
      // eslint-disable-next-line no-restricted-syntax -- the historical portal revision is authorized for the exact candidate the list scope just located; only a boolean leaves this adapter
      const authorized = await Page.authorizeLocatedPageRead(record.located, { _id: new Types.ObjectId(scope.actorId) }, {});
      listStorage.rememberAuthorized(candidate, scope, authorized);
      return true;
    } catch (err) {
      if (classifyPageReadError(err) === null) throw err;
      return false;
    }
  };

  // A redirect stub the list's own filter drops: the point read decides whether the caller may follow it.
  const isOccupiedByReadableStub: PageListAccessAuthorizer['isOccupiedByReadableStub'] = async (path, scope) => {
    assertIssued(scope);
    try {
      // eslint-disable-next-line no-restricted-syntax -- decided by authorizePageRead right below; only a boolean leaves this helper
      const page = await Page.findOne({ path }).select(DECISION_PAGE_FIELDS).exec();
      if (!page || page.redirectTo == null) return false;
      return (await authorizePageRead(crowi, page, new Types.ObjectId(scope.actorId), 'read', { lifecycle: 'any' })) === 'allow';
    } catch {
      return false;
    }
  };

  /**
   * The access of the sidebar rows a scan of the very `scope` returned. Their ids are read again under the viewer that
   * scope was issued with, so a Page that moved or went unreadable since the scan is unknown (null) rather than decided
   * from the scan. A row this adapter's repository did not return under this scope is unknown, and so is its id.
   */
  const projectChildCallerAccess = async (
    scope: PageListReadScope,
    rows: readonly PageChildDescendantRow[],
    credential: CallerAccessCredential,
    report: ReturnType<typeof createCallerAccessNullReporter>,
  ): Promise<ListAccessMap> => {
    const nulls = new Map<string, PageCallerAccess | null>(rows.map((row) => [row.id, null]));
    if (rows.length === 0) return nulls;
    const viewer = getPageListScopeViewer(scope);
    if (viewer === undefined || scope.lifecycle !== 'live') {
      report('no-model-context');
      return nulls;
    }
    const known = new Set<string>();
    const unknown = new Set<string>();
    for (const row of rows) {
      const id = listStorage.getChildRowId(row, scope);
      if (id === undefined) unknown.add(row.id);
      else known.add(id);
    }
    if (unknown.size > 0) report('evidence-malformed');
    // A row without evidence that shares an id with a scanned row must not hand it a decision.
    const ids = [...known].filter((id) => !unknown.has(id));
    if (ids.length === 0) return nulls;
    try {
      // eslint-disable-next-line no-restricted-syntax -- re-reads the exact output rows under the issued list scope before projecting caller access
      const reread = await Page.find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) }, $and: [viewer.readFilter] })
        .select(DECISION_PAGE_FIELDS)
        .lean<Record<string, unknown>[]>()
        .exec();
      const access = await projectViewerCallerAccess(crowi, viewer, reread, credential, report);
      for (const id of ids) nulls.set(id, access.get(id) ?? null);
    } catch (err) {
      report('reread-failed', err);
      for (const id of ids) nulls.set(id, null);
    }
    return nulls;
  };

  const projectCallerAccess: PageListAccessAuthorizer['projectCallerAccess'] = async (batches, credential) => {
    const report = createCallerAccessNullReporter();
    return Promise.all(
      batches.map(async (batch): Promise<ReadonlyMap<string, PageCallerAccess | null>> => {
        if (batch.kind === 'children') return projectChildCallerAccess(batch.scope, batch.rows, credential, report);
        const { scope, rows } = batch;
        const nulls = new Map<string, PageCallerAccess | null>(rows.map((row) => [row.id, null]));
        if (rows.length === 0) return nulls;
        const viewer = getPageListScopeViewer(scope);
        if (viewer === undefined) {
          report('no-model-context');
          return nulls;
        }
        const pages = rows.map((row) => listStorage.getRowPage(row, scope));
        if (pages.some((page) => page === undefined)) {
          report('evidence-malformed');
          // The rows whose evidence is intact are still projected; the others stay null.
        }
        const known = pages.flatMap((page) => (page === undefined ? [] : [page]));
        if (known.length === 0) return nulls;
        const access = await projectViewerCallerAccess(crowi, viewer, known, credential, report);
        for (const [id, value] of access) nulls.set(id, value);
        return nulls;
      }),
    );
  };

  return { authorizePortalRevision, isOccupiedByReadableStub, projectCallerAccess };
};
