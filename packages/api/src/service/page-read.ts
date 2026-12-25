import type { FeedItemReadState, PageReadResponse, PageUnreadResponse } from '@crowi/api-contract';

import type { PageListRowSource, PageRepository } from 'src/repository/page-repository';
import type { PageReadRepository, PageReadRow } from 'src/repository/page-read-repository';
import { issuePageListScope, type PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import { isValidObjectId } from 'src/util/object-id';

export const FEED_READ_BASELINE_LOOKBACK_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export type PageReadPredicateInput = Readonly<{
  /** The Page's canonical `revision` pointer; null when it has none. */
  pageRevisionId: string | null;
  pageUpdatedAt: unknown;
  baselineAt: Date;
  row: PageReadRow | null | undefined;
}>;

/** The one definition of "unread": lists, filters, counts and "mark all read" all go through it. */
export const isPageUnread = ({ pageRevisionId, pageUpdatedAt, baselineAt, row }: PageReadPredicateInput): boolean => {
  if (!pageRevisionId) return false;
  // Marked unread by the reader: the baseline does not apply.
  if (row && row.lastReadRevisionId === null) return true;
  return pageUpdatedAt instanceof Date && pageUpdatedAt > baselineAt && row?.lastReadRevisionId !== pageRevisionId;
};

type ListedPage = Pick<PageListRowSource, 'id' | 'canonicalRevisionId' | 'updatedAt'>;

/** `isPageUnread` for a list row and the reader's stored row of it. */
export const isListedPageUnread = (page: ListedPage, row: PageReadRow | undefined, baselineAt: Date): boolean =>
  isPageUnread({ pageRevisionId: page.canonicalRevisionId ?? null, pageUpdatedAt: page.updatedAt, baselineAt, row });

/** The reader's baseline, fixed at `now` minus the lookback the first time it is asked for. */
export const ensureReadBaseline = (reads: Pick<PageReadRepository, 'findOrCreateBaseline'>, userId: string, now: Date): Promise<Date> =>
  reads.findOrCreateBaseline({ userId, baselineAt: new Date(now.getTime() - FEED_READ_BASELINE_LOOKBACK_DAYS * DAY_MS) });

/** The read state to report for each of these list rows. */
export const readStateForPages = async (
  reads: Pick<PageReadRepository, 'findByUserAndPageIds'>,
  input: Readonly<{ userId: string; rows: readonly ListedPage[]; baselineAt: Date }>,
): Promise<(row: ListedPage) => FeedItemReadState> => {
  const states = await reads.findByUserAndPageIds(
    input.userId,
    input.rows.map((row) => row.id),
  );
  return (row) => {
    const state = states.get(row.id);
    return {
      unread: isListedPageUnread(row, state, input.baselineAt),
      lastReadRevisionId: state?.lastReadRevisionId ?? null,
      readAt: state?.readAt?.toISOString() ?? null,
    };
  };
};

export type MarkPageReadInput = Readonly<{ pageId: string; actorId: string; revisionId?: string; now: Date }>;
export type MarkPageUnreadInput = Readonly<{ pageId: string; actorId: string }>;
export type MarkPageReadResult = (Readonly<{ kind: 'ok' }> & PageReadResponse) | Readonly<{ kind: 'hidden' }>;
export type MarkPageUnreadResult = (Readonly<{ kind: 'ok' }> & PageUnreadResponse) | Readonly<{ kind: 'hidden' }>;

export type PageReadDependencies = Readonly<{
  authorizer: PageListReadAuthorizer;
  pages: Pick<PageRepository, 'readReadablePageRevisions'>;
  reads: PageReadRepository;
}>;

export type PageReadServices = Readonly<{
  markPageRead: (input: MarkPageReadInput) => Promise<MarkPageReadResult>;
  markPageUnread: (input: MarkPageUnreadInput) => Promise<MarkPageUnreadResult>;
}>;

export const createPageReadServices = (deps: PageReadDependencies): PageReadServices => {
  /** The canonical revision pointer of a Page the actor may see on its screen, or undefined when they may not. */
  const readRevision = async (actorId: string, pageId: string): Promise<Readonly<{ revisionId: string | null }> | undefined> => {
    if (!isValidObjectId(pageId)) return undefined;
    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'any' });
    const [found] = await deps.pages.readReadablePageRevisions(scope, [pageId]);
    return found;
  };

  return {
    markPageRead: async ({ pageId, actorId, revisionId: shownRevisionId, now }) => {
      const page = await readRevision(actorId, pageId);
      if (!page) return { kind: 'hidden' };
      const { revisionId } = page;
      // A Page without a pointer, or a screen showing another version than the current one, records nothing.
      if (revisionId === null || (shownRevisionId !== undefined && shownRevisionId !== revisionId)) {
        const row = (await deps.reads.findByUserAndPageIds(actorId, [pageId])).get(pageId);
        return {
          kind: 'ok',
          pageId,
          marked: false,
          revisionId,
          previousRevisionId: row?.lastReadRevisionId ?? null,
          readAt: row?.readAt?.toISOString() ?? null,
        };
      }
      const before = await deps.reads.setReadState({ userId: actorId, pageId, lastReadRevisionId: revisionId, readAt: now });
      return { kind: 'ok', pageId, marked: true, revisionId, previousRevisionId: before?.lastReadRevisionId ?? null, readAt: now.toISOString() };
    },

    markPageUnread: async ({ pageId, actorId }) => {
      if (!(await readRevision(actorId, pageId))) return { kind: 'hidden' };
      const before = await deps.reads.setReadState({ userId: actorId, pageId, lastReadRevisionId: null, readAt: null });
      return { kind: 'ok', pageId, previousRevisionId: before?.lastReadRevisionId ?? null };
    },
  };
};
